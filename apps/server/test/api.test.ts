import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Item, ItemEvent, Settings, SourceResult } from '@gc/shared';
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/db.js';
import type { PriceSource } from '../src/sources/types.js';
import { cleanup, comparable, sourceResult, tempDir } from './helpers.js';

const photo = (color = '#884422', width = 3000) =>
  sharp({ create: { width, height: 1000, channels: 3, background: color } })
    .withExif({ IFD0: { ImageDescription: 'secret-place' } })
    .jpeg()
    .toBuffer();

function fakeSource(search: PriceSource['search']): PriceSource {
  return { id: 'kleinanzeigen', info: () => ({ id: 'kleinanzeigen', enabled: true, configured: true }), search };
}

async function start(opts: { dataDir?: string; webDir?: string; search?: PriceSource['search'] } = {}) {
  const dataDir = opts.dataDir ?? tempDir();
  const search = vi.fn(opts.search ?? (async (q: string[]) => sourceResult([30, 40, 50], { query: q[0], totalOffers: 80 })));
  const app = await buildApp(
    loadConfig({ GC_DATA_DIR: dataDir, GC_WEB_DIR: opts.webDir ?? '/nonexistent' }),
    { sources: [fakeSource(search)], fetch: async () => { throw new Error('no network in tests'); } },
  );
  cleanup(() => app.close());
  await app.inject({ method: 'PUT', url: '/api/settings', payload: { ai: { identify: { provider: 'mock' }, relevance: { provider: 'mock' } } } });
  return { app, dataDir, search };
}
type App = Awaited<ReturnType<typeof start>>['app'];

async function upload(app: App, files: { name?: string; data: Buffer }[], fields: Record<string, string> = {}, field = 'images') {
  const form = new FormData();
  for (const f of files) form.append(field, new Blob([new Uint8Array(f.data)], { type: 'image/jpeg' }), f.name ?? 'a.jpg');
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  const req = new Request('http://x/', { method: 'POST', body: form });
  return app.inject({
    method: 'POST', url: '/api/items',
    headers: { 'content-type': req.headers.get('content-type')! }, payload: Buffer.from(await req.arrayBuffer()),
  });
}

const getItem = async (app: App, id: string) => (await app.inject(`/api/items/${id}`)).json<Item>();
const settled = (app: App, id: string) =>
  vi.waitFor(async () => {
    const item = await getItem(app, id);
    if (item.status !== 'done' && item.status !== 'error') throw new Error(item.status);
    return item;
  }, 5000);

it('takes photos from upload to a valued item', async () => {
  const { app, dataDir } = await start();
  const res = await upload(app, [{ name: '../../etc/passwd.jpg', data: await photo() }, { data: await photo('#112233') }], { batchId: 'barn-1' });
  expect(res.statusCode).toBe(201);
  const created = res.json<Item[]>();
  expect(created.map((i) => [i.status, i.batchId])).toEqual([['queued', 'barn-1'], ['queued', 'barn-1']]);

  const item = await settled(app, created[0]!.id);
  expect(item).toMatchObject({
    status: 'done', identifiedBy: { provider: 'mock' },
    valuation: { minPriceEur: 30, realisticPriceEur: 29, offerCount: 80, verdict: 'green' },
  });

  const image = await app.inject(item.imageUrl);
  expect(image.headers['content-type']).toBe('image/jpeg');
  const meta = await sharp(image.rawPayload).metadata();
  expect([meta.width, meta.exif]).toEqual([2000, undefined]);
  expect((await sharp((await app.inject(item.thumbUrl)).rawPayload).metadata()).width).toBe(400);
  expect(readdirSync(join(dataDir, 'uploads')).every((f) => /^[0-9a-f-]{36}(_thumb)?\.jpg$/.test(f))).toBe(true);
  expect((await app.inject('/media/..%2Fgarbage-collector.sqlite')).statusCode).toBe(404);

  await settled(app, created[1]!.id);
  expect((await app.inject('/api/items?batchId=barn-1')).json()).toHaveLength(2);
  expect((await app.inject('/api/items?batchId=other')).json()).toHaveLength(0);
  const csv = await app.inject('/api/export.csv?batchId=barn-1');
  expect(csv.headers['content-type']).toContain('text/csv');
  expect(csv.body.trim().split('\r\n')).toHaveLength(3);

  expect((await app.inject({ method: 'DELETE', url: `/api/items/${item.id}` })).statusCode).toBe(204);
  expect(existsSync(join(dataDir, item.imageUrl.replace('/media', 'uploads')))).toBe(false);
  expect((await app.inject(`/api/items/${item.id}`)).json()).toEqual({ error: { code: 'not_found', message: 'Item not found' } });
});

it('rejects bad uploads as a whole and leaves no files behind', async () => {
  const { app, dataDir } = await start();
  const bad = await upload(app, [{ data: await photo() }, { name: 'x.jpg', data: Buffer.from('not an image') }]);
  expect([bad.statusCode, bad.json().error.code]).toEqual([415, 'unsupported_image']);
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>');
  expect((await upload(app, [{ data: svg }])).statusCode).toBe(415);
  expect((await upload(app, [{ data: Buffer.alloc(21 * 1024 * 1024) }])).statusCode).toBe(413);
  const tiny = await photo('#000000', 10);
  expect((await upload(app, Array(51).fill({ data: tiny }))).statusCode).toBe(413);
  expect((await upload(app, [])).statusCode).toBe(400);
  expect((await upload(app, [{ data: tiny }], { batchId: '../x' })).json().error.code).toBe('invalid_batch_id');
  expect(readdirSync(join(dataDir, 'uploads'))).toEqual([]);
  expect((await app.inject('/api/items')).json()).toEqual([]);
});

it('recomputes on patches and keeps user decisions', async () => {
  const { app, search } = await start({
    search: async (q) => sourceResult([], { query: q[0], comparables: [comparable(5), comparable(40), comparable(50)] }),
  });
  const [{ id }] = (await upload(app, [{ data: await photo() }])).json<[Item]>();
  expect((await settled(app, id)).valuation!.minPriceEur).toBe(40);
  const patch = async (payload: object) => (await app.inject({ method: 'PATCH', url: `/api/items/${id}`, payload })).json<Item>();

  const url = 'https://example.test/5';
  expect((await patch({ comparableOverrides: [{ url, relevant: true }] })).valuation).toMatchObject({ minPriceEur: 5, verdict: 'red' });
  expect((await patch({ manual: [{ source: 'ebay', minPriceEur: 3, offerCount: 4 }] })).valuation).toMatchObject({ minPriceEur: 3 });
  expect((await patch({ manual: [] })).valuation!.minPriceEur).toBe(5);

  expect((await patch({ identification: { name: 'Neu' } })).status).toBe('done');
  expect(search).toHaveBeenCalledTimes(1);
  expect(await patch({ identification: { searchQueries: ['neue suche'] } })).toMatchObject({ status: 'pricing', sources: [] });
  const again = await settled(app, id);
  expect(search).toHaveBeenLastCalledWith(['neue suche'], expect.anything(), expect.anything());
  expect(again).toMatchObject({ identification: { name: 'Neu' }, valuation: { minPriceEur: 5 } });
  expect((await app.inject({ method: 'PATCH', url: `/api/items/${id}`, payload: { manual: [{ source: 'x' }] } })).statusCode).toBe(400);

  // A new threshold changes finished items.
  await app.inject({ method: 'PUT', url: '/api/settings', payload: { thresholdEur: 2 } });
  expect((await getItem(app, id)).valuation).toMatchObject({ effectiveThresholdEur: 2, verdict: 'green' });
});

it('stores a provider failure on the item, which can be named by hand or retried', async () => {
  const { app } = await start();
  await app.inject({ method: 'PUT', url: '/api/settings', payload: { ai: { identify: { provider: 'anthropic-api' } } } });
  const [{ id }] = (await upload(app, [{ data: await photo() }])).json<[Item]>();
  expect(await settled(app, id)).toMatchObject({ status: 'error', error: { code: 'provider_unavailable', message: 'ANTHROPIC_API_KEY is not set' } });

  const nameless = await app.inject({ method: 'PATCH', url: `/api/items/${id}`, payload: { identification: { brand: 'X' } } });
  expect(nameless.statusCode).toBe(409);
  await app.inject({ method: 'PATCH', url: `/api/items/${id}`, payload: { identification: { name: 'Milchkanne' } } });
  const named = await settled(app, id);
  expect(named).toMatchObject({ status: 'done', identification: { searchQueries: ['Milchkanne'] } });
  expect(named.error).toBeUndefined();

  await app.inject({ method: 'PUT', url: '/api/settings', payload: { ai: { identify: { provider: 'mock' } } } });
  expect((await app.inject({ method: 'POST', url: `/api/items/${id}/retry` })).json()).toMatchObject({ status: 'queued', sources: [] });
  expect(await settled(app, id)).toMatchObject({ status: 'done', identifiedBy: { provider: 'mock' } });
});

it('resumes unfinished items after a restart', async () => {
  const dataDir = tempDir();
  const first = await start({ dataDir, search: (_q, _s, signal) => new Promise<SourceResult>((_r, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))) });
  const [{ id }] = (await upload(first.app, [{ data: await photo() }])).json<[Item]>();
  await vi.waitFor(async () => expect((await getItem(first.app, id)).status).toBe('pricing'), 5000);
  await first.app.close();

  const store = new Store(dataDir);
  expect(store.get(id)!.item.status).toBe('pricing');
  store.close();
  const second = await start({ dataDir });
  expect(await settled(second.app, id)).toMatchObject({ status: 'done', valuation: { minPriceEur: 30 } });
});

it('streams item events', async () => {
  const { app } = await start();
  await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = app.server.address() as { port: number };
  const abort = new AbortController();
  const res = await fetch(`http://127.0.0.1:${port}/api/events`, { signal: abort.signal });
  expect(res.headers.get('content-type')).toContain('text/event-stream');
  const [{ id }] = (await upload(app, [{ data: await photo() }])).json<[Item]>();
  await settled(app, id);
  await app.inject({ method: 'DELETE', url: `/api/items/${id}` });

  let text = '';
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  while (!text.includes('"deleted"')) text += (await reader.read()).value ?? '';
  abort.abort();
  const events = [...text.matchAll(/^data: (.*)$/gm)].map((m) => JSON.parse(m[1]!) as ItemEvent);
  expect(events.map((e) => (e.type === 'item' ? e.item.status : e.type))).toEqual(['queued', 'identifying', 'pricing', 'done', 'deleted']);
});

it('validates settings, merges them deeply and never exposes keys', async () => {
  const { app } = await start();
  const put = (payload: object) => app.inject({ method: 'PUT', url: '/api/settings', payload });
  expect((await put({ sources: { kleinanzeigen: { cacheHours: 48 } } })).json<Settings>().sources).toEqual({
    kleinanzeigen: { enabled: true, minDelayMs: 4000, cacheHours: 48 }, ebay: { enabled: true, marketplace: 'EBAY_DE' },
  });
  expect((await put({ sources: { kleinanzeigen: { minDelayMs: 0 } } })).statusCode).toBe(400);
  expect((await put({ ai: { identify: { provider: 'claude-cli', model: '--dangerously-skip-permissions' } } })).statusCode).toBe(400);
  expect((await put({ ai: { ollamaUrl: 'file:///etc/passwd' } })).statusCode).toBe(400);
  expect((await put({ apiKey: 'x' })).json()).not.toHaveProperty('apiKey');
  const cross = await app.inject({ method: 'PUT', url: '/api/settings', headers: { 'sec-fetch-site': 'cross-site' }, payload: {} });
  expect(cross.statusCode).toBe(403);
  const providers = (await app.inject('/api/providers')).json<{ id: string; available: boolean }[]>();
  expect(providers.map((p) => p.id)).toEqual(['claude-cli', 'codex-cli', 'ollama', 'anthropic-api', 'openai-compatible', 'mock']);
  expect((await app.inject('/api/sources')).json()).toHaveLength(2);
  expect((await app.inject('/api/health')).json()).toMatchObject({ ok: true });
});

it('serves the PWA with a fallback for client routes only', async () => {
  const webDir = tempDir();
  mkdirSync(join(webDir, 'assets'));
  writeFileSync(join(webDir, 'index.html'), '<h1>app</h1>');
  writeFileSync(join(webDir, 'assets/a.js'), '1');
  const { app } = await start({ webDir });
  expect((await app.inject('/')).body).toBe('<h1>app</h1>');
  expect((await app.inject('/settings/ai')).body).toBe('<h1>app</h1>');
  expect((await app.inject('/')).headers['cache-control']).toBe('no-cache');
  expect((await app.inject('/assets/a.js')).headers['cache-control']).toContain('immutable');
  expect((await app.inject('/assets/missing.js')).statusCode).toBe(404);
  expect((await app.inject('/api/nope')).json().error.code).toBe('not_found');
});
