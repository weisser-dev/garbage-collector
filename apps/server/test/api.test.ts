import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Item, ItemEvent, Settings, SourceResult } from '@gc/shared';
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/db.js';
import type { Provider } from '../src/providers/types.js';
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

const MOCK = { provider: 'mock' as const };
const MOCK_AI = { identify: MOCK, escalation: { to: MOCK }, grouping: MOCK, objects: MOCK, text: MOCK, relevance: MOCK };

async function start(opts: { dataDir?: string; webDir?: string; search?: PriceSource['search']; providers?: Provider[] } = {}) {
  const dataDir = opts.dataDir ?? tempDir();
  const search = vi.fn(opts.search ?? (async (q: string[]) => sourceResult([30, 40, 50], { query: q[0], totalOffers: 80 })));
  const app = await buildApp(
    loadConfig({ GC_DATA_DIR: dataDir, GC_WEB_DIR: opts.webDir ?? '/nonexistent' }),
    { sources: [fakeSource(search)], providers: opts.providers, fetch: async () => { throw new Error('no network in tests'); } },
  );
  cleanup(() => app.close());
  await app.inject({ method: 'PUT', url: '/api/settings', payload: { ai: MOCK_AI } });
  return { app, dataDir, search };
}
type App = Awaited<ReturnType<typeof start>>['app'];

async function upload(app: App, files: { name?: string; data: Buffer }[], fields: Record<string, string> = {}, field = 'images') {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  for (const f of files) form.append(field, new Blob([new Uint8Array(f.data)], { type: 'image/jpeg' }), f.name ?? 'a.jpg');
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
  expect([meta.width, meta.exif]).toEqual([3000, undefined]); // up to 4000 px are kept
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

// --- Several photos per item ---------------------------------------------------------------------------------------

const post = async (app: App, url: string, payload: object = {}) => app.inject({ method: 'POST', url, payload });
const COLORS = ['#101010', '#303030', '#505050', '#707070', '#909090'];

/** Uploads n held photos named 0.jpg, 1.jpg, ... and returns their items in upload order. */
async function hold(app: App, n: number, batchId = 'b') {
  const files = await Promise.all(COLORS.slice(0, n).map(async (c, i) => ({ name: `${i}.jpg`, data: await photo(c, 500) })));
  return (await upload(app, files, { batchId, hold: '1' })).json<Item[]>();
}
const names = (i: Item) => i.photos.map((p) => p.originalName).join('');
const batch = async (app: App, id = 'b') => (await app.inject(`/api/items?batchId=${id}`)).json<Item[]>();
const allDone = (app: App) =>
  vi.waitFor(async () => {
    const items = await batch(app);
    if (!items.every((i) => i.status === 'done')) throw new Error(items.map((i) => i.status).join());
    return items.reverse(); // upload order
  }, 5000);

function fakeAi(group: Provider['runJson']): Provider {
  return { id: 'ollama', supportsVision: true, availability: async () => ({ available: true }), runJson: group };
}

it('holds uploads until the batch is processed, one item per photo', async () => {
  const { app, search } = await start();
  const items = await hold(app, 2);
  expect(items.map((i) => [i.status, i.photos.length, i.checkAnswers])).toEqual([['waiting', 1, {}], ['waiting', 1, {}]]);
  await new Promise((r) => setTimeout(r, 50));
  expect(search).not.toHaveBeenCalled();
  const res = await post(app, '/api/batches/b/process', { grouping: 'separate' });
  expect(res.statusCode).toBe(200);
  expect(res.json()).toHaveLength(2);
  expect((await allDone(app)).map(names)).toEqual(['0.jpg', '1.jpg']);
  // Repeating it is harmless.
  const again = await post(app, '/api/batches/b/process', { grouping: 'auto' });
  expect([again.statusCode, again.json<Item[]>().map((i) => i.status)]).toEqual([200, ['done', 'done']]);
  expect((await post(app, '/api/batches/none/process', { grouping: 'auto' })).json()).toEqual([]);
  expect((await post(app, '/api/batches/b/process', { grouping: 'x' })).statusCode).toBe(400);
});

it('processes a batch as one object', async () => {
  const { app } = await start();
  const [first] = await hold(app, 3);
  const res = await post(app, '/api/batches/b/process', { grouping: 'together' });
  expect(res.json<Item[]>().map((i) => [i.id, names(i)])).toEqual([[first!.id, '0.jpg1.jpg2.jpg']]);
  const [item] = await allDone(app);
  expect(item).toMatchObject({ imageUrl: item!.photos[0]!.imageUrl, originalName: '0.jpg' });
});

it('sorts a batch into objects and announces the merged items', async () => {
  const { app } = await start();
  const items = await hold(app, 5);
  expect((await post(app, '/api/batches/b/process', { grouping: 'auto' })).json<Item[]>().every((i) => i.status === 'grouping')).toBe(true);
  expect((await post(app, `/api/items/${items[0]!.id}/retry`)).json().error.code).toBe('grouping_in_progress');
  expect((await allDone(app)).map(names)).toEqual(['0.jpg1.jpg', '2.jpg', '3.jpg4.jpg']);
  expect((await app.inject(`/api/items/${items[1]!.id}`)).statusCode).toBe(404);
});

it('does not ask a model about a single waiting photo, and keeps photos apart when grouping fails', async () => {
  const group = vi.fn(async () => ({ groups: [{ photos: [1, 2], certain: true }, { photos: [2], certain: true }] }));
  const { app } = await start({ providers: [fakeAi(group)] });
  await app.inject({ method: 'PUT', url: '/api/settings', payload: { ai: { grouping: { provider: 'ollama' } } } });
  await hold(app, 1);
  await post(app, '/api/batches/b/process', { grouping: 'auto' });
  await allDone(app);
  expect(group).not.toHaveBeenCalled();

  await hold(app, 2);
  await post(app, '/api/batches/b/process', { grouping: 'auto' });
  const items = await allDone(app);
  expect(items).toHaveLength(3);
  expect(items.filter((i) => i.groupingNote).map((i) => i.groupingNote)).toEqual(Array(2).fill(expect.stringContaining('photo 2 into two groups')));
});

it('continues grouping after a restart', async () => {
  const dataDir = tempDir();
  const never = fakeAi((req) => new Promise((_r, reject) => req.signal.addEventListener('abort', () => reject(new Error('aborted')))));
  const first = await start({ dataDir, providers: [never] });
  await first.app.inject({ method: 'PUT', url: '/api/settings', payload: { ai: { grouping: { provider: 'ollama' } } } });
  await hold(first.app, 2);
  await post(first.app, '/api/batches/b/process', { grouping: 'auto' });
  await first.app.close();
  const store = new Store(dataDir);
  expect(store.list('b').map((r) => r.item.status)).toEqual(['grouping', 'grouping']);
  store.close();
  const second = await start({ dataDir, providers: [fakeAi(async () => ({ groups: [{ photos: [1, 2], certain: true }] }))] });
  expect((await allDone(second.app)).map(names)).toEqual(['0.jpg1.jpg']);
});

it('merges in the given order and splits again', async () => {
  const { app, dataDir } = await start();
  const [a, b, c] = (await hold(app, 3)) as [Item, Item, Item];
  // Held items stay held.
  expect((await post(app, '/api/items/merge', { ids: [b.id, a.id] })).json()).toMatchObject({ id: b.id, status: 'waiting' });
  await post(app, '/api/batches/b/process', { grouping: 'separate' });
  await allDone(app);
  const merged = (await post(app, '/api/items/merge', { ids: [b.id, c.id] })).json<Item>();
  expect([merged.id, merged.status, names(merged), merged.identification]).toEqual([b.id, 'queued', '1.jpg0.jpg2.jpg', undefined]);
  expect((await post(app, '/api/items/merge', { ids: [b.id, b.id] })).statusCode).toBe(400);
  expect((await post(app, '/api/items/merge', { ids: [b.id, c.id] })).statusCode).toBe(404);
  await allDone(app);

  const ids = merged.photos.map((p) => p.id);
  expect((await post(app, `/api/items/${b.id}/split`, { photoIds: ids })).json().error.code).toBe('invalid_split');
  expect((await post(app, `/api/items/${b.id}/split`, { photoIds: ['x'] })).statusCode).toBe(400);
  const parts = (await post(app, `/api/items/${b.id}/split`, { photoIds: [ids[0], ids[2]] })).json<Item[]>();
  expect(parts.map((i) => [names(i), i.status, i.batchId])).toEqual([['0.jpg', 'queued', 'b'], ['1.jpg2.jpg', 'queued', 'b']]);
  expect(parts[0]!.imageUrl).toBe(a.imageUrl);
  await allDone(app);

  // Deleting an item removes the files of all its photos and no others.
  await app.inject({ method: 'DELETE', url: `/api/items/${parts[1]!.id}` });
  expect(readdirSync(join(dataDir, 'uploads')).sort()).toEqual([`${ids[1]}.jpg`, `${ids[1]}_thumb.jpg`].sort());
});

it('reorders photos without a new lookup', async () => {
  const { app, search } = await start();
  await hold(app, 3);
  await post(app, '/api/batches/b/process', { grouping: 'together' });
  const [item] = await allDone(app);
  const patch = (photoOrder: string[]) => app.inject({ method: 'PATCH', url: `/api/items/${item!.id}`, payload: { photoOrder } });
  const ids = item!.photos.map((p) => p.id);
  const res = (await patch([ids[2]!, ids[0]!, ids[1]!])).json<Item>();
  expect([names(res), res.originalName, res.imageUrl, res.status]).toEqual(['2.jpg0.jpg1.jpg', '2.jpg', item!.photos[2]!.imageUrl, 'done']);
  expect((await patch([ids[0]!, ids[0]!, ids[1]!])).statusCode).toBe(400);
  expect((await patch([ids[0]!])).statusCode).toBe(400);
  expect(search).toHaveBeenCalledTimes(1);
});

it('uses check answers for the price without a new lookup, and writes a listing', async () => {
  const { app, search } = await start();
  const [{ id }] = (await upload(app, [{ name: 'Mühle.jpg', data: await photo() }])).json<[Item]>();
  const before = await settled(app, id);
  const url = `/api/items/${id}`;
  const patch = (payload: object) => app.inject({ method: 'PATCH', url, payload });
  expect((await patch({ listing: { title: 'x' } })).statusCode).toBe(409);
  expect((await patch({ checkAnswers: { nope: 'no' } })).json().error.code).toBe('unknown_check');
  await patch({ identification: { checks: [
    { id: 'works', question: { de: 'Geht es?', en: 'Works?' }, ifNo: 'defective' },
    { id: 'lid', question: { de: 'Deckel da?', en: 'Lid?' }, ifNo: 'discount', discountPct: 50, seenInPhotos: 'no' },
  ] } });
  expect((await patch({ checkAnswers: { lid: 'no' } })).json()).toMatchObject({
    checkAnswers: { lid: 'no' }, valuation: { basePriceEur: 29, realisticPriceEur: 14.5, untestedCheckIds: ['works'], verdict: 'red' },
  });
  expect(search).toHaveBeenCalledTimes(1);

  const listed = (await post(app, `${url}/listing`)).json<Item>().listing!;
  expect(listed).toMatchObject({ title: before.identification!.name, priceEur: 15, edited: false, generatedBy: { provider: 'mock' } });
  expect(listed.description).toContain('Funktion wurde nicht geprüft');
  expect((await patch({ listing: { title: 'Mein Titel' } })).json().listing).toMatchObject({ title: 'Mein Titel', edited: true, priceEur: 15 });
  expect((await patch({ listing: { title: 'x'.repeat(66) } })).statusCode).toBe(400);
  expect((await post(app, `${url}/listing`)).json().listing.title).toBe('Mein Titel');
  expect((await post(app, `${url}/listing`, { regenerate: true })).json().listing).toMatchObject({ title: listed.title, edited: false });

  const [head, row] = (await app.inject('/api/export.csv')).body.trim().split('\r\n') as [string, string];
  expect(head).toContain('photo_count');
  expect(row).toContain('lid: 50 % off');
});

it('makes an enhanced copy, replaces it, and offers downloads with a readable name', async () => {
  const { app, dataDir } = await start({ providers: [
    { ...fakeAi(async () => ({})), id: 'codex-cli', availability: async () => ({ available: false }) },
  ] });
  const [created] = (await upload(app, [{ name: 'Mühle.jpg', data: await photo('#446688') }])).json<[Item]>();
  const item = await settled(app, created.id);
  const url = `/api/items/${item.id}/photos/${item.photos[0]!.id}/enhance`;
  const one = (await post(app, url, { method: 'basic' })).json<Item>().photos[0]!;
  expect(one).toMatchObject({ enhancedBy: 'basic', imageUrl: item.imageUrl });
  const two = (await post(app, url, { method: 'basic' })).json<Item>().photos[0]!;
  expect((await app.inject(one.enhancedUrl!)).statusCode).toBe(404);
  const file = await app.inject(`${two.enhancedUrl}?download=1`);
  expect((await sharp(file.rawPayload).metadata()).width).toBe(1600);
  expect(file.headers['content-disposition']).toContain(encodeURIComponent(item.identification!.name));
  expect((await app.inject(two.enhancedUrl!)).headers['content-disposition']).toBeUndefined();

  const codex = await post(app, url, { method: 'codex' });
  expect([codex.statusCode, codex.json().error.code]).toEqual([501, 'image_edit_unavailable']);
  expect((await post(app, `/api/items/${item.id}/photos/x/enhance`, { method: 'basic' })).statusCode).toBe(404);
  await app.inject({ method: 'DELETE', url: `/api/items/${item.id}` });
  expect(readdirSync(join(dataDir, 'uploads'))).toEqual([]);
});

it('upgrades a database from before photos and checks', async () => {
  const dataDir = tempDir();
  const id = '11111111-2222-4333-8444-555555555555';
  const old = {
    aiExcluded: {}, overrides: {},
    item: {
      id, batchId: 'b', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', status: 'done', originalName: 'alt.jpg',
      imageUrl: `/media/${id}.jpg`, thumbUrl: `/media/${id}_thumb.jpg`, sources: [], manual: [],
      identification: { name: 'Alt', category: '', condition: 'used', conditionNotes: { de: '', en: '' }, summary: { de: '', en: '' }, searchQueries: ['alt'], confidence: 0.9 },
      valuation: { realisticPriceEur: 29, comparableCount: 3 },
    },
  };
  mkdirSync(join(dataDir, 'uploads'));
  writeFileSync(join(dataDir, 'uploads', `${id}.jpg`), await photo());
  const store = new Store(dataDir);
  store.insert([old as unknown as Parameters<Store['insert']>[0][0]]);
  store.db.pragma('user_version = 0');
  store.close();

  const { app } = await start({ dataDir });
  expect(await getItem(app, id)).toMatchObject({
    photos: [{ id, originalName: 'alt.jpg', imageUrl: `/media/${id}.jpg` }], checkAnswers: {}, identification: { checks: [] },
  });
  expect((await app.inject(`/media/${id}.jpg`)).statusCode).toBe(200);
  await post(app, `/api/items/${id}/retry`);
  expect((await settled(app, id)).status).toBe('done');
});

it('keeps "provider default" as the model after a restart', async () => {
  const dataDir = tempDir();
  const first = await start({ dataDir });
  await first.app.inject({ method: 'PUT', url: '/api/settings', payload: { ai: { identify: { provider: 'claude-cli', model: '' } } } });
  await first.app.close();
  const app = await buildApp(loadConfig({ GC_DATA_DIR: dataDir, GC_WEB_DIR: '/nonexistent' }), { sources: [] });
  cleanup(() => app.close());
  expect((await app.inject('/api/settings')).json<Settings>().ai.identify).toEqual({ provider: 'claude-cli', model: '' });
});
