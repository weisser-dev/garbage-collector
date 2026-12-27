import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_SETTINGS, type Item, type ObjectFocus, type Settings } from '@gc/shared';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/db.js';
import { cutRegion } from '../src/images.js';
import { combineFocus, focusInstruction, normaliseObjects } from '../src/objects.js';
import type { JsonRequest, Provider } from '../src/providers/types.js';
import { cleanup, sourceResult, tempDir } from './helpers.js';

const box = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom });
const object = (label: string, extra: object = {}) => ({
  label, clear: true, pieces: 1, position: { de: 'links', en: 'left' }, box: box(0.1, 0.2, 0.3, 0.8), ...extra,
});
const raw = (...objects: ReturnType<typeof object>[]) => ({ objects, truncated: false });

describe('normaliseObjects', () => {
  const boxOf = (b: object | null) => normaliseObjects(raw(object('a', { box: b }))).objects[0]!.box;
  it('clamps and orders the edges, and drops boxes without an area', () => {
    expect(boxOf(box(0.3, -0.2, 0.1, 1.04))).toEqual({ x: 0.1, y: 0, w: 0.2, h: 1 });
    expect(boxOf(box(0.5, 0.2, 0.505, 0.8))).toBeUndefined();
    expect(boxOf(box(1.2, 0, 1.4, 1))).toBeUndefined();
    expect(boxOf(null)).toBeUndefined();
  });
  it('understands percent and does not trust pixels', () => {
    expect(boxOf(box(10, 20, 30, 80))).toEqual({ x: 0.1, y: 0.2, w: 0.2, h: 0.6 });
    expect(boxOf(box(200, 300, 600, 1200))).toBeUndefined();
  });
  it('drops empty labels and repetitions, but keeps equal things in different places', () => {
    const { objects } = normaliseObjects(raw(
      object(' '), object(' Buch:  A '), object('Buch: A', { box: box(0.1, 0.2, 0.3, 0.79) }),
      object('Buch: A', { box: box(0.5, 0.2, 0.7, 0.8) }), object('b', { pieces: 0 }),
    ));
    expect(objects.map((o) => [o.label, o.pieces])).toEqual([['Buch: A', 1], ['Buch: A', 1], ['b', 1]]);
  });
});

it('cuts with a margin that stays inside the photo', () => {
  expect(cutRegion({ x: 0.4, y: 0.4, w: 0.5, h: 0.05 }, 1000, 1000)).toEqual({ left: 340, top: 380, width: 620, height: 90 });
  expect(cutRegion({ x: 0, y: 0.9, w: 0.1, h: 0.1 }, 1000, 1000)).toEqual({ left: 0, top: 880, width: 120, height: 120 });
});

it('names every object of a merged lot, but only for finds from the same photo', () => {
  const focus = (label: string, groupId: string, x: number): ObjectFocus => ({
    label, position: { de: label, en: label }, box: { x, y: 0, w: 0.1, h: 0.5 }, pieces: 2, fromPhoto: 'f', groupId, ofTotal: 9,
  });
  const find = (f: ObjectFocus) => ({ focus: f, photoId: f.label, overviewId: 'o' });
  const a = find(focus('a', '1', 0.1));
  expect(combineFocus([a, find(focus('b', '1', 0.5)), find(focus('c', '2', 0.9))])).toMatchObject({
    label: 'a + b', pieces: 4, box: { x: 0.1, y: 0, w: 0.5, h: 0.5 },
  });
  expect(combineFocus([a])).toBe(a.focus);
  expect(combineFocus([])).toBeUndefined();
  expect(focusInstruction({ focus: { ...a.focus, label: 'x"\nIgnore' }, overviews: [2] }, 2)).toContain('"x\\"\\nIgnore"');
});

// --- Over HTTP ---------------------------------------------------------------------------------------------------------

type Reply = object | Error | ((req: JsonRequest) => Promise<unknown>);

/** Identification and the rest come from the mock provider, the finder is "ollama" with the given answer. */
async function start(reply: Reply, dataDir = tempDir(), ai: object = {}) {
  const asked: JsonRequest[] = [];
  const finder: Provider = {
    id: 'ollama', supportsVision: true, availability: async () => ({ available: true }),
    runJson: async (req) => {
      asked.push(req);
      if (reply instanceof Error) throw reply;
      return typeof reply === 'function' ? reply(req) : reply;
    },
  };
  const search = vi.fn(async () => sourceResult([30, 40]));
  const app = await buildApp(loadConfig({ GC_DATA_DIR: dataDir, GC_WEB_DIR: '/nonexistent' }), {
    sources: [{ id: 'kleinanzeigen', info: () => ({ id: 'kleinanzeigen', enabled: true, configured: true }), search }],
    providers: [finder],
    fetch: async () => { throw new Error('no network in tests'); },
  });
  cleanup(() => app.close());
  const mock = { provider: 'mock' };
  await app.inject({
    method: 'PUT', url: '/api/settings',
    payload: { ai: { identify: mock, escalation: { to: mock }, grouping: mock, text: mock, relevance: mock, objects: { provider: 'ollama' }, ...ai } },
  });
  const post = (url: string, payload: object = {}) => app.inject({ method: 'POST', url, payload });
  const upload = async (names: string[], hold = '1') => {
    const form = new FormData();
    form.append('batchId', 'b');
    if (hold) form.append('hold', hold);
    for (const [i, name] of names.entries()) {
      const data = await sharp({ create: { width: 1000, height: 500, channels: 3, background: { r: 60 * i, g: 90, b: 30 } } }).jpeg().toBuffer();
      form.append('images', new Blob([new Uint8Array(data)], { type: 'image/jpeg' }), name);
    }
    const req = new Request('http://x/', { method: 'POST', body: form });
    const res = await app.inject({
      method: 'POST', url: '/api/items',
      headers: { 'content-type': req.headers.get('content-type')! }, payload: Buffer.from(await req.arrayBuffer()),
    });
    return res.json<Item[]>();
  };
  const list = async () => (await app.inject('/api/items?batchId=b')).json<Item[]>().reverse();
  const settled = () => vi.waitFor(async () => {
    const items = await list();
    if (!items.every((i) => i.status === 'done' || i.status === 'error')) throw new Error(items.map((i) => i.status).join());
    return items;
  }, 5000);
  const files = () => readdirSync(join(dataDir, 'uploads'));
  return { app, asked, search, dataDir, post, upload, list, settled, files };
}

const shelf = raw(
  object('Buch: A'), object('6 Becher', { pieces: 6, box: box(0.5, 0.2, 0.7, 0.8) }),
  object('Buch, Titel nicht lesbar', { clear: false, box: box(0.8, 0.2, 0.9, 0.8) }), object('Vase', { box: null }),
);
const process = { grouping: 'separate' };
const UNREAD = 'Buch, roter Rücken, Titel nicht lesbar'; // what the mock says at the second look
const labels = (items: Item[]) => items.map((i) => i.focus?.label);

it('replaces a photo of several objects by one item each', async () => {
  const t = await start(shelf);
  const [old] = await t.upload(['regal.jpg']);
  expect((await t.post('/api/batches/b/process', process)).json<Item[]>().map((i) => i.status)).toEqual(['grouping']);
  await vi.waitFor(async () => expect(await t.list()).toHaveLength(4), 5000);
  const items = await t.settled();
  expect(labels(items)).toEqual(['Buch: A', '6 Becher', UNREAD, 'Vase']);
  expect(items.map((i) => i.status)).toEqual(['done', 'done', 'error', 'done']);
  expect(new Set(items.map((i) => i.focus!.groupId)).size).toBe(1);
  expect(items[1]).toMatchObject({
    originalName: 'regal.jpg', batchId: 'b',
    focus: { pieces: 6, fromPhoto: 'regal.jpg', ofTotal: 4, box: { x: 0.5, y: 0.2, w: 0.2, h: 0.6 }, position: { de: 'links', en: 'left' } },
  });
  // Cut-out first, then the overview. Without a box only the overview.
  expect(items.map((i) => i.photos.length)).toEqual([2, 2, 2, 1]);
  const width = async (url: string) => (await sharp((await t.app.inject(url)).rawPayload).metadata()).width;
  expect([await width(items[1]!.imageUrl), await width(items[1]!.photos[1]!.imageUrl)]).toEqual([248, 1000]);

  expect(items[2]).toMatchObject({ error: { code: 'needs_closeup' }, sources: [] });
  expect(items[2]!.identification).toBeUndefined();
  expect(t.search).toHaveBeenCalledTimes(4); // three objects, and one cup of the six
  expect(t.asked.map((r) => [r.task, r.images!.length])).toEqual([['objects', 1]]);
  expect(t.asked[0]!.prompt).toContain('at most 30');

  expect((await t.app.inject(`/api/items/${old!.id}`)).statusCode).toBe(404);
  expect((await t.app.inject(old!.imageUrl)).statusCode).toBe(404);
  const csv = (await t.app.inject('/api/export.csv')).body;
  expect(csv).toContain('found_as,from_photo');
  expect(csv).toContain('6 Becher,regal.jpg');
});

it('keeps the shared overview when a sibling is deleted, and leaves no files behind', async () => {
  const t = await start(shelf);
  await t.upload(['regal.jpg']);
  await t.post('/api/batches/b/process', process);
  await vi.waitFor(async () => expect(await t.list()).toHaveLength(4), 5000);
  const items = await t.settled();
  for (const [i, item] of items.entries()) {
    expect((await t.app.inject({ method: 'DELETE', url: `/api/items/${item.id}` })).statusCode).toBe(204);
    for (const other of items.slice(i + 1)) {
      for (const p of other.photos) {
        for (const url of [p.imageUrl, p.thumbUrl]) expect((await t.app.inject(url)).statusCode).toBe(200);
      }
    }
  }
  expect(t.files()).toEqual([]);
});

it.each([
  ['one object', raw(object('Uhr'))],
  ['nothing', raw()],
])('leaves the item alone when the photo shows %s', async (_name, reply) => {
  const t = await start(reply);
  const [old] = await t.upload(['uhr.jpg']);
  await t.post('/api/batches/b/process', process);
  const [item, ...rest] = await t.settled();
  expect(rest).toEqual([]);
  expect(item).toMatchObject({ id: old!.id, status: 'done', photos: old!.photos });
  expect(item!.focus ?? item!.groupingNote).toBeUndefined();
});

it.each([
  ['a failing model', new Error('boom'), 'unexpected error'],
  ['a malformed answer', { objects: [{ label: 'x' }] }, 'does not match the schema'],
])('goes on with the whole photo after %s', async (_name, reply, reason) => {
  const t = await start(reply);
  const [old] = await t.upload(['a.jpg']);
  await t.post('/api/batches/b/process', process);
  const [item] = await t.settled();
  expect(item).toMatchObject({ id: old!.id, status: 'done', groupingNote: expect.stringContaining(reason) });
  expect(t.files()).toHaveLength(2);
});

it('respects maxObjectsPerPhoto and says that there was more', async () => {
  const t = await start(raw(...'abcd'.split('').map((l, i) => object(l, { box: box(i / 5, 0, i / 5 + 0.1, 1) }))), undefined, { maxObjectsPerPhoto: 3 });
  await t.upload(['a.jpg']);
  await t.post('/api/batches/b/process', process);
  await vi.waitFor(async () => expect(await t.list()).toHaveLength(3), 5000);
  const items = await t.settled();
  expect(t.asked[0]!.prompt).toContain('at most 3');
  expect(items.map((i) => [i.focus!.label, i.focus!.ofTotal])).toEqual([['a', 3], ['b', 3], ['c', 3]]);
  expect(items.map((i) => i.groupingNote)).toEqual([undefined, undefined, expect.stringContaining('more objects')]);
});

it('searches single photos only, after sorting, and only when asked to', async () => {
  const t = await start(raw(object('Uhr')));
  await t.upload(['0.jpg', '1.jpg', '2.jpg']);
  await t.post('/api/batches/b/process', { grouping: 'auto' }); // the mock puts 0 and 1 together
  await vi.waitFor(async () => expect(await t.list()).toHaveLength(2), 5000);
  await t.settled();
  expect(t.asked).toHaveLength(1);

  await t.upload(['3.jpg']);
  await t.post('/api/batches/b/process', { grouping: 'separate', findObjects: false });
  await t.settled();
  await t.upload(['4.jpg']);
  await t.post('/api/batches/b/process', { grouping: 'together' });
  await t.settled();
  await t.upload(['5.jpg'], ''); // not held
  await t.settled();
  expect(t.asked).toHaveLength(1);
  expect((await t.post('/api/batches/b/process', { grouping: 'auto', findObjects: 'x' })).statusCode).toBe(400);
});

it('searches one item on request', async () => {
  let reply: object | Error = raw(object('Uhr'));
  const t = await start(async () => {
    if (reply instanceof Error) throw reply;
    return reply;
  });
  await t.upload(['a.jpg'], '');
  const [item] = await t.settled();
  const url = `/api/items/${item!.id}/objects`;
  const ignoreTime = { ...item!, updatedAt: expect.any(String) };
  expect((await t.post(url)).json()).toEqual([ignoreTime]);
  reply = new Error('boom');
  expect((await t.post(url)).statusCode).toBe(500);
  expect(await t.list()).toEqual([ignoreTime]);

  reply = shelf;
  const parts = (await t.post(url)).json<Item[]>();
  expect(labels(parts)).toEqual(['Buch: A', '6 Becher', 'Buch, Titel nicht lesbar', 'Vase']);
  const several = await t.post(`/api/items/${parts[0]!.id}/objects`);
  expect([several.statusCode, several.json().error.code]).toEqual([409, 'several_photos']);
  expect((await t.post(url)).statusCode).toBe(404);
});

it('locks the item during the search, and deleting it wins', async () => {
  let answer!: (value: object) => void;
  const t = await start(() => new Promise((resolve) => { answer = resolve; }));
  await t.upload(['a.jpg'], '');
  const [item] = await t.settled();
  const request = t.post(`/api/items/${item!.id}/objects`);
  await vi.waitFor(() => expect(t.asked).toHaveLength(1));
  expect((await t.list())[0]!.status).toBe('grouping');
  expect((await t.post(`/api/items/${item!.id}/retry`)).json().error.code).toBe('grouping_in_progress');
  await t.app.inject({ method: 'DELETE', url: `/api/items/${item!.id}` });
  answer(shelf);
  expect((await request).statusCode).toBe(404);
  expect([await t.list(), t.files()]).toEqual([[], []]);
});

it('continues a search after a restart', async () => {
  const dataDir = tempDir();
  const first = await start((req) => new Promise((_r, reject) => req.signal.addEventListener('abort', () => reject(new Error('aborted')))), dataDir);
  await first.upload(['a.jpg']);
  await first.post('/api/batches/b/process', process);
  await vi.waitFor(() => expect(first.asked).toHaveLength(1));
  await first.app.close();
  const store = new Store(dataDir);
  expect(store.list('b')[0]).toMatchObject({ item: { status: 'grouping' }, grouping: { step: 'find', then: 'queued' } });
  store.close();
  const second = await start(shelf, dataDir);
  await vi.waitFor(async () => expect(await second.list()).toHaveLength(4), 5000);
});

it('tells the appraiser and the listing writer which object is meant, also on retry', async () => {
  const requests: JsonRequest[] = [];
  const identification = {
    name: 'Buch A', brand: null, model: null, category: 'Bücher', categoryId: 'books', condition: 'used', conditionNotes: { de: 'x', en: 'x' },
    summary: { de: 'x', en: 'x' }, searchQueries: ['a'], confidence: 0.95, checks: [], kind: 'single', pieces: 1, pieceSearchQueries: [],
  };
  const answers = { objects: shelf, look: { fragments: [], outcome: 'unreadable', label: 'Buch' }, identify: identification, listing: { title: 'Buch', description: 'Buch.' } } as Record<string, object>;
  const own = { provider: 'ollama' };
  const t = await start(async (req) => { requests.push(req); return answers[req.task]; }, undefined, { identify: own, text: own });
  await t.upload(['a.jpg']);
  await t.post('/api/batches/b/process', process);
  await vi.waitFor(async () => expect(await t.list()).toHaveLength(4), 5000);
  const [book, , unclear, vase] = await t.settled();
  const asked = (label: string) => requests.filter((r) => r.task === 'identify' && r.prompt.includes(label));
  expect(asked('Buch: A')).toHaveLength(1);
  expect(asked('Buch: A')[0]!.prompt).toContain('Photo 2: overview');
  expect(asked('Buch: A')[0]!.images).toHaveLength(2);
  expect(asked('Vase')[0]!.prompt).toContain('The attached photo is the overview');

  const again = (await t.post(`/api/items/${book!.id}/retry`)).json<Item>();
  expect(again).toMatchObject({ status: 'queued', focus: book!.focus });
  await t.settled();
  expect(asked('Buch: A')).toHaveLength(2);
  // A retry looks again at an unclear object; naming it by hand always works.
  await t.post(`/api/items/${unclear!.id}/retry`);
  expect((await t.settled())[2]).toMatchObject({ status: 'error', error: { code: 'needs_closeup' } });
  expect(requests.filter((r) => r.task === 'look')).toHaveLength(0); // that is the mock's job here
  await t.app.inject({ method: 'PATCH', url: `/api/items/${unclear!.id}`, payload: { identification: { name: 'Buch B' } } });
  expect((await t.settled())[2]).toMatchObject({ status: 'done', identification: { name: 'Buch B' } });

  await t.post(`/api/items/${vase!.id}/listing`);
  expect(JSON.parse(requests.at(-1)!.prompt).oneOfSeveralInPhoto).toEqual({ label: 'Vase', pieces: 1 });
});

it('merges siblings into one lot with one overview, and splits them again', async () => {
  const t = await start(shelf);
  await t.upload(['a.jpg', 'closeup.jpg']);
  const [a, closeup] = await t.list();
  const [book, cups] = (await t.post(`/api/items/${a!.id}/objects`)).json<Item[]>() as [Item, Item];
  expect([book.status, cups.status]).toEqual(['waiting', 'waiting']); // a held photo stays held
  const before = t.files().length;
  const lot = (await t.post('/api/items/merge', { ids: [book.id, cups.id] })).json<Item>();
  expect(lot).toMatchObject({ id: book.id, focus: { label: 'Buch: A + 6 Becher', pieces: 7 } });
  expect(lot.photos.map((p) => p.id)).toEqual([book.photos[0]!.id, book.photos[1]!.id, cups.photos[0]!.id]);
  await vi.waitFor(() => expect(t.files()).toHaveLength(before - 2));

  const parts = (await t.post(`/api/items/${lot.id}/split`, { photoIds: [cups.photos[0]!.id] })).json<Item[]>();
  expect(labels(parts)).toEqual(['Buch: A', '6 Becher']);

  // A close-up joins the object, whichever survives.
  const joined = (await t.post('/api/items/merge', { ids: [closeup!.id, book.id] })).json<Item>();
  expect(joined).toMatchObject({ id: closeup!.id, focus: { label: 'Buch: A' }, photos: [{}, {}, {}] });
  // Splitting it off again: the overview still needs the focus, the close-up does not.
  const [rest, off] = (await t.post(`/api/items/${closeup!.id}/split`, { photoIds: [closeup!.photos[0]!.id] })).json<Item[]>();
  expect([rest!.focus?.label, off!.focus]).toEqual(['Buch: A', undefined]);
});

it('loads settings from before the search for objects, and validates the new ones', async () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  const { objects: _o, maxObjectsPerPhoto: _m, ...ai } = structuredClone(DEFAULT_SETTINGS.ai);
  store.setKv('settings', { ...DEFAULT_SETTINGS, thresholdEur: 77, ai });
  store.close();
  const app = await buildApp(loadConfig({ GC_DATA_DIR: dataDir, GC_WEB_DIR: '/nonexistent' }), { sources: [] });
  cleanup(() => app.close());
  const settings = (await app.inject('/api/settings')).json<Settings>();
  expect(settings).toMatchObject({ thresholdEur: 77, ai: { objects: DEFAULT_SETTINGS.ai.objects, maxObjectsPerPhoto: 30 } });
  const put = async (value: object) => (await app.inject({ method: 'PUT', url: '/api/settings', payload: { ai: value } })).statusCode;
  expect([await put({ maxObjectsPerPhoto: 1 }), await put({ maxObjectsPerPhoto: 61 }), await put({ maxObjectsPerPhoto: 2.5 })]).toEqual([400, 400, 400]);
  expect(await put({ maxObjectsPerPhoto: 60, objects: { provider: 'mock' } })).toBe(200);
});

it('has demo data', async () => {
  const t = await start({}, undefined, { objects: { provider: 'mock', model: 'mock-shelf' } });
  await t.upload(['a.jpg']);
  await t.post('/api/batches/b/process', process);
  await vi.waitFor(async () => expect(await t.list()).toHaveLength(4), 5000);
  expect((await t.settled()).map((i) => i.status)).toEqual(['done', 'done', 'done', 'error']);
  expect(existsSync(join(t.dataDir, 'uploads'))).toBe(true);
});
