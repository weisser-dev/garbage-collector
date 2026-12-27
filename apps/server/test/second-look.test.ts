import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Item } from '@gc/shared';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/db.js';
import { lookImages } from '../src/images.js';
import { normaliseLook } from '../src/objects.js';
import type { JsonRequest, Provider } from '../src/providers/types.js';
import { cleanup, sourceResult, tempDir } from './helpers.js';

// Real image work, slow on a busy machine.
vi.setConfig({ testTimeout: 20_000 });

describe('second look answer', () => {
  const look = (outcome: 'readable' | 'completed' | 'unreadable', fragments: string[], label: string) =>
    normaliseLook({ outcome, fragments, label }).outcome;
  it('accepts a completed title only if it contains everything that was read', () => {
    const label = 'Buch: Ludwig Ganghofer, Die Trutze von Trutzberg';
    expect(look('completed', ['GANGHOFER', 'DIE TRU', 'VON', 'TRUTZB'], label)).toBe('completed');
    expect(look('completed', ['GANGHOFER', 'DER HOHE SCH'], label)).toBe('unreadable');
    expect(look('completed', ['Die'], label)).toBe('unreadable');
    expect(look('completed', [], label)).toBe('unreadable');
    expect(look('completed', ['E. Marlitt', 'GOLDEL'], 'Buch: Eugenie Marlitt, Goldelse')).toBe('completed');
    expect(look('completed', ['MÜHLE', 'Schloß'], 'Buch: Die Muehle am Schloss')).toBe('unreadable');
    expect(look('completed', ['MÜHL', 'Schloß'], 'Buch: Die Mühle am Schloss')).toBe('completed');
  });
  it('forgives one half-covered letter, and does not pass on a rejected guess', () => {
    const label = 'Buch: Ludwig Ganghofer, Die Trutze von Trutzberg';
    expect(look('completed', ['GANGHO', 'DIE TRU', 'VON', 'TRUTZBI'], label)).toBe('completed');
    expect(look('completed', ['GANGHO', 'DIE TRX'], label)).toBe('unreadable');
    expect(normaliseLook({ outcome: 'completed', fragments: ['BERG HEIMAT'], label })).toEqual({ outcome: 'unreadable', label: '' });
    expect(normaliseLook({ outcome: 'unreadable', fragments: [], label: 'Buch: \\"Welt\\"' }).label).toBe('Buch: "Welt"');
  });
  it('leaves the other answers alone, but wants a label for a name', () => {
    expect(look('readable', [], 'Vase aus Glas')).toBe('readable');
    expect(look('readable', [], ' ')).toBe('unreadable');
    expect(look('unreadable', ['x'], '')).toBe('unreadable');
  });
});

describe('pictures for the second look', () => {
  const size = async (b: Buffer) => { const m = await sharp(b).metadata(); return [m.width, m.height]; };
  const photo = (width: number, height: number) =>
    sharp({ create: { width, height, channels: 3, background: '#303030' } }).jpeg().toBuffer();
  it('enlarges and turns a narrow spine, and shows it plain and with its surroundings', async () => {
    const { images, turned } = await lookImages(await photo(2000, 1500), { x: 0.5, y: 0.2, w: 0.05, h: 0.5 });
    expect(turned).toBe(true);
    const [large, plain, around] = await Promise.all(images.map(size)) as [number[], number[], number[]];
    expect(plain).toEqual([140, 790]);
    expect(large[0]).toBeLessThanOrEqual(2000);
    expect(large[0]! / plain[1]!).toBeCloseTo(large[1]! / plain[0]!, 1);
    expect(large[1]).toBeGreaterThan(330);
    expect(around[0]).toBeGreaterThan(2.5 * plain[0]!);
  });
  it('never exceeds the size for models, also at the edge of a large photo', async () => {
    const { images, turned } = await lookImages(await photo(4000, 3000), { x: 0, y: 0, w: 0.9, h: 0.9 });
    expect(turned).toBe(false);
    for (const image of images) expect(Math.max(...(await size(image)) as [number, number])).toBeLessThanOrEqual(2000);
  });
});

// --- Over HTTP ---------------------------------------------------------------------------------------------------------

const box = (left: number, right: number) => ({ left, top: 0.2, right, bottom: 0.8 });
const found = (label: string, clear: boolean, at: number, withBox = true) => ({
  label, clear, pieces: 1, position: { de: 'links', en: 'left' }, box: withBox ? box(at, at + 0.1) : null,
});
const MOCK = { provider: 'mock' };
const UNCLEAR = 'Buch: Ganghofer, Die Tru…';
const completed = { fragments: ['GANGHOFER', 'DIE TRU'], outcome: 'completed', label: 'Buch: Ganghofer, Die Trutze von Trutzberg' };
const unreadable = { fragments: [], outcome: 'unreadable', label: 'Buch, dunkel' };

async function start(opts: { look: (req: JsonRequest) => unknown; objects?: object[]; ai?: object; dataDir?: string }) {
  const dataDir = opts.dataDir ?? tempDir();
  const asked: JsonRequest[] = [];
  const ai: Provider = {
    id: 'ollama', supportsVision: true, availability: async () => ({ available: true }),
    runJson: async (req) => {
      asked.push(req);
      if (req.task === 'objects') return { objects: opts.objects ?? [found('Vase', true, 0.1), found(UNCLEAR, false, 0.5)], truncated: false };
      if (req.task === 'look') return opts.look(req);
      return {
        name: 'Ding', brand: null, model: null, category: 'x', categoryId: 'books', condition: 'used', conditionNotes: { de: '', en: '' },
        summary: { de: 'x', en: 'x' }, searchQueries: ['q'], confidence: 0.5, checks: [], kind: 'single', pieces: 1, pieceSearchQueries: [],
      };
    },
  };
  const search = vi.fn(async () => sourceResult([30]));
  const app = await buildApp(loadConfig({ GC_DATA_DIR: dataDir, GC_WEB_DIR: '/nonexistent' }), {
    sources: [{ id: 'kleinanzeigen', info: () => ({ id: 'kleinanzeigen', enabled: true, configured: true }), search }],
    providers: [ai],
    fetch: async () => { throw new Error('no network in tests'); },
  });
  cleanup(() => app.close());
  const own = { provider: 'ollama', model: 'small' };
  await app.inject({ method: 'PUT', url: '/api/settings', payload: { ai: {
    identify: own, objects: own, escalation: { enabled: true, to: { provider: 'ollama', model: 'large' } }, text: MOCK, relevance: MOCK, grouping: MOCK, ...opts.ai,
  } } });
  const post = (url: string, payload: object = {}) => app.inject({ method: 'POST', url, payload });
  const list = async () => (await app.inject('/api/items?batchId=b')).json<Item[]>().reverse();
  const settled = (count: number) => vi.waitFor(async () => {
    const items = await list();
    if (items.length !== count || !items.every((i) => i.status === 'done' || i.status === 'error')) throw new Error(items.map((i) => i.status).join());
    return items;
  }, 15_000);
  const run = async () => {
    const form = new FormData();
    form.append('batchId', 'b');
    form.append('hold', '1');
    const data = await sharp({ create: { width: 2200, height: 1100, channels: 3, background: '#504030' } }).jpeg().toBuffer();
    form.append('images', new Blob([new Uint8Array(data)]), 'regal.jpg');
    const req = new Request('http://x/', { method: 'POST', body: form });
    await app.inject({
      method: 'POST', url: '/api/items',
      headers: { 'content-type': req.headers.get('content-type')! }, payload: Buffer.from(await req.arrayBuffer()),
    });
    await post('/api/batches/b/process', { grouping: 'separate' });
  };
  const looks = () => asked.filter((r) => r.task === 'look');
  return { app, asked, looks, search, dataDir, post, list, settled, run };
}

it('completes a covered title with one extra call, and says so', async () => {
  const t = await start({ look: () => completed });
  await t.run();
  const item = (await t.settled(2))[1]!;
  expect(item).toMatchObject({ status: 'done', focus: { label: completed.label }, groupingNote: 'Title completed from a partly covered spine - check it' });
  expect(t.looks()).toHaveLength(1);
  expect(t.looks()[0]).toMatchObject({ model: 'large', images: [expect.anything(), expect.anything(), expect.anything()] });
  expect(t.looks()[0]!.prompt).toContain(UNCLEAR);
  // The finder gets 2000 px although 2200 are stored.
  expect((await sharp(t.asked[0]!.images![0]!).metadata()).width).toBe(2000);
  expect((await sharp((await t.app.inject(item.photos[1]!.imageUrl)).rawPayload).metadata()).width).toBe(2200);

  // The appraiser keeps the title, and there is no second opinion on top. The clear object still gets one.
  const identify = t.asked.filter((r) => r.task === 'identify');
  const [mine, others] = [true, false].map((x) => identify.filter((r) => r.prompt.includes('Trutzberg') === x));
  expect(mine!.map((r) => r.model)).toEqual(['small']);
  expect(mine![0]!.prompt).toContain('only one known work fits');
  expect(others!.map((r) => r.model)).toEqual(['small', 'large']);

  // Retry appraises again with the label it has, and keeps the warning.
  await t.post(`/api/items/${item.id}/retry`);
  expect((await t.settled(2))[1]).toMatchObject({ focus: { label: completed.label }, groupingNote: expect.stringContaining('completed') });
  expect(t.looks()).toHaveLength(1);
});

it('uses the finder model when second opinions are off, and needs no note for a readable title', async () => {
  const t = await start({ look: () => ({ ...completed, outcome: 'readable' }), ai: { escalation: { enabled: false } } });
  await t.run();
  const item = (await t.settled(2))[1]!;
  expect([item.status, item.groupingNote, t.looks()[0]!.model]).toEqual(['done', undefined, 'small']);
});

it('stays a close-up request when it cannot be read, until a retry can', async () => {
  let answer: unknown = unreadable;
  const t = await start({ look: () => { if (answer instanceof Error) throw answer; return answer; } });
  await t.run();
  const [, item] = await t.settled(2);
  expect(item).toMatchObject({ status: 'error', error: { code: 'needs_closeup' }, focus: { label: 'Buch, dunkel' }, sources: [] });
  expect(t.search).toHaveBeenCalledTimes(1);

  const again = async (next: unknown) => {
    answer = next;
    expect((await t.post(`/api/items/${item!.id}/retry`)).json()).toMatchObject({ status: 'queued' });
    return (await t.settled(2))[1]!;
  };
  expect(await again(new Error('boom'))).toMatchObject({ error: { code: 'needs_closeup' }, groupingNote: expect.stringContaining('failed') });
  expect(await again({ nonsense: 1 })).toMatchObject({ error: { code: 'needs_closeup' }, groupingNote: expect.stringContaining('schema') });
  // An item the user has already seen does not vanish by itself.
  expect(await again({ ...unreadable, outcome: 'not_for_sale' })).toMatchObject({
    error: { code: 'needs_closeup' }, groupingNote: expect.stringContaining('nothing to sell'), focus: { label: 'Buch, dunkel' },
  });
  // A completed title that does not fit what was read is not used, not even as the label.
  expect(await again({ ...completed, fragments: ['EDELWEISSKÖNIG'] })).toMatchObject({
    error: { code: 'needs_closeup' }, focus: { label: 'Buch, dunkel' },
  });
  const done = await again(completed);
  expect(done).toMatchObject({ status: 'done', focus: { label: completed.label } });
  expect(done.error).toBeUndefined();
});

it('drops what is no object, but never the last item of a photo', async () => {
  const junk = { fragments: [], outcome: 'not_for_sale', label: 'Regalbrett' };
  const t = await start({ look: () => junk });
  await t.run();
  const [vase] = await t.settled(1);
  expect(vase!.focus!.label).toBe('Vase');
  expect(readdirSync(join(t.dataDir, 'uploads'))).toHaveLength(4);

  const only = await start({ look: () => junk, objects: [found('a', false, 0.1), found('b', false, 0.5)] });
  await only.run();
  expect(await only.settled(1)).toMatchObject([{ error: { code: 'needs_closeup' }, groupingNote: expect.stringContaining('nothing to sell') }]);
});

it('does not ask again when there is no region to enlarge', async () => {
  const t = await start({ look: () => completed, objects: [found('Vase', true, 0.1), found(UNCLEAR, false, 0, false)] });
  await t.run();
  expect((await t.settled(2))[1]).toMatchObject({ error: { code: 'needs_closeup' }, focus: { label: UNCLEAR } });
  expect(t.looks()).toEqual([]);
});

it('continues after a restart', async () => {
  const dataDir = tempDir();
  const first = await start({
    dataDir, look: (req) => new Promise((_r, reject) => req.signal.addEventListener('abort', () => reject(new Error('aborted')))),
  });
  await first.run();
  await vi.waitFor(() => expect(first.looks()).toHaveLength(1), 5000);
  await first.app.close();
  const store = new Store(dataDir);
  expect(store.list('b')[0]).toMatchObject({ look: 'first', item: { status: 'identifying' } });
  store.close();
  const second = await start({ dataDir, look: () => completed });
  expect((await second.settled(2))[1]).toMatchObject({ status: 'done', focus: { label: completed.label } });
});
