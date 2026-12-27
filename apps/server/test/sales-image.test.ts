import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Item } from '@gc/shared';
import sharp from 'sharp';
import { expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import type { Provider } from '../src/providers/types.js';
import { cleanup, sourceResult, tempDir } from './helpers.js';

type Edit = NonNullable<Provider['editImage']>;
const png = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: '#dddddd' } }).png().toBuffer();

const MOCK = { provider: 'mock' };

async function start(editImage?: Edit) {
  const dataDir = tempDir();
  const codex: Provider = {
    id: 'codex-cli', supportsVision: true, availability: async () => ({ available: editImage !== undefined }),
    runJson: async () => ({}), editImage: editImage ?? (async () => { throw new Error('must not be asked'); }),
  };
  const app = await buildApp(loadConfig({ GC_DATA_DIR: dataDir, GC_WEB_DIR: '/nonexistent' }), {
    sources: [{
      id: 'kleinanzeigen', info: () => ({ id: 'kleinanzeigen', enabled: true, configured: true }), search: async () => sourceResult([30, 40]),
    }],
    providers: [codex],
    fetch: async () => { throw new Error('no network in tests'); },
  });
  cleanup(() => app.close());
  await app.inject({ method: 'PUT', url: '/api/settings', payload: { ai: {
    identify: { provider: 'mock', model: 'mock-set' }, escalation: { to: MOCK }, grouping: MOCK, text: MOCK, relevance: MOCK,
    objects: { provider: 'mock', model: 'mock-shelf' },
  } } });
  const settled = (id: string) => vi.waitFor(async () => {
    const item = (await app.inject(`/api/items/${id}`)).json<Item>();
    if (item.status !== 'done') throw new Error(item.status);
    return item;
  }, 5000);
  const upload = async (names = ['a.jpg'], hold = false) => {
    const form = new FormData();
    if (hold) form.append('hold', '1');
    for (const name of names) {
      const data = await sharp({ create: { width: 1000, height: 500, channels: 3, background: '#775533' } }).jpeg().toBuffer();
      form.append('images', new Blob([new Uint8Array(data)]), name);
    }
    const req = new Request('http://x/', { method: 'POST', body: form });
    const res = await app.inject({
      method: 'POST', url: '/api/items',
      headers: { 'content-type': req.headers.get('content-type')! }, payload: Buffer.from(await req.arrayBuffer()),
    });
    const items = res.json<Item[]>();
    return hold ? items : Promise.all(items.map((i) => settled(i.id)));
  };
  const post = (url: string, payload: object = {}) => app.inject({ method: 'POST', url, payload });
  const draw = (id: string) => post(`/api/items/${id}/sales-image`);
  const files = () => readdirSync(join(dataDir, 'uploads'));
  return { app, upload, settled, post, draw, files };
}

it('draws, serves, limits and deletes sales pictures', async () => {
  const edit = vi.fn<Edit>(async () => png(2000, 1500));
  const t = await start(edit);
  const [item] = (await t.upload()) as [Item];
  const res = await t.draw(item.id);
  expect(res.statusCode).toBe(200);
  const [image] = res.json<Item>().salesImages!;
  expect(image).toMatchObject({ generatedBy: { provider: 'codex-cli' }, createdAt: expect.any(String) });
  expect(edit.mock.calls[0]![0].images).toHaveLength(1);
  expect(edit.mock.calls[0]![0].prompt).toContain('"pieces": 6');
  expect(edit.mock.calls[0]![0].prompt).toContain('Photo 1: the object');

  const file = await t.app.inject(`${image!.imageUrl}?download=1`);
  const meta = await sharp(file.rawPayload).metadata();
  expect([meta.format, meta.width, meta.height]).toEqual(['jpeg', 1600, 1200]);
  expect(file.headers['content-disposition']).toContain('6 Zinnbecher mit Tiermotiven Verkaufsbild 1.jpg');
  expect((await sharp((await t.app.inject(image!.thumbUrl)).rawPayload).metadata()).width).toBe(400);

  for (let i = 2; i <= 6; i++) expect((await t.draw(item.id)).json<Item>().salesImages).toHaveLength(i);
  const over = await t.draw(item.id);
  expect([over.statusCode, over.json().error.code]).toEqual([409, 'too_many_sales_images']);
  expect(edit).toHaveBeenCalledTimes(6);

  const url = `/api/items/${item.id}/sales-image/${image!.id}`;
  const after = await t.app.inject({ method: 'DELETE', url });
  expect([after.statusCode, after.json<Item>().salesImages!.some((s) => s.id === image!.id)]).toEqual([200, false]);
  expect((await t.app.inject(image!.imageUrl)).statusCode).toBe(404);
  expect((await t.app.inject({ method: 'DELETE', url })).statusCode).toBe(404);

  // They survive a retry and go with the item.
  await t.post(`/api/items/${item.id}/retry`);
  expect((await t.settled(item.id)).salesImages).toHaveLength(5);
  await t.app.inject({ method: 'DELETE', url: `/api/items/${item.id}` });
  expect(t.files()).toEqual([]);
});

it('answers 409 when nothing can draw or the item is not identified yet', async () => {
  const t = await start();
  const [item] = (await t.upload()) as [Item];
  const none = await t.draw(item.id);
  expect([none.statusCode, none.json().error.code]).toEqual([409, 'image_model_unavailable']);
  const [held] = (await t.upload(['b.jpg'], true)) as [Item];
  const early = await t.draw(held.id);
  expect([early.statusCode, early.json().error.code]).toEqual([409, 'item_not_ready']);
  expect((await t.draw('nope')).statusCode).toBe(404);
});

it.each([
  ['no picture', async () => Buffer.from('nope')],
  ['a tiny picture', () => png(200, 200)],
  ['a stripe', () => png(1500, 500)],
])('refuses %s and stores nothing', async (_name, edit) => {
  const t = await start(edit);
  const [item] = (await t.upload()) as [Item];
  const before = t.files();
  const res = await t.draw(item.id);
  expect([res.statusCode, res.json().error.code]).toEqual([502, 'sales_image_failed']);
  expect(t.files()).toEqual(before);
  expect((await t.settled(item.id)).salesImages).toBeUndefined();
});

it('draws once for two requests, and leaves nothing behind when the item is deleted meanwhile', async () => {
  let finish!: (image: Buffer) => void;
  const edit = vi.fn<Edit>(() => new Promise((resolve) => { finish = resolve; }));
  const t = await start(edit);
  const [item] = (await t.upload()) as [Item];
  const requests = [t.draw(item.id), t.draw(item.id)];
  await vi.waitFor(() => expect(edit).toHaveBeenCalled());
  await t.app.inject({ method: 'DELETE', url: `/api/items/${item.id}` });
  finish(await png(1024, 1024));
  expect((await Promise.all(requests)).map((r) => r.statusCode)).toEqual([404, 404]);
  expect(edit).toHaveBeenCalledTimes(1);
  expect(t.files()).toEqual([]);
});

it('keeps the pictures of the survivor of a merge, and drops them when objects replace the item', async () => {
  const edit = vi.fn<Edit>(async () => png(1024, 1024));
  const t = await start(edit);
  const [a, b] = (await t.upload(['a.jpg', 'b.jpg'])) as [Item, Item];
  const [mine] = (await t.draw(a.id)).json<Item>().salesImages!;
  const [other] = (await t.draw(b.id)).json<Item>().salesImages!;
  expect((await t.post('/api/items/merge', { ids: [a.id, b.id] })).json<Item>().salesImages).toEqual([mine]);
  await vi.waitFor(async () => expect((await t.app.inject(other!.imageUrl)).statusCode).toBe(404));
  await t.settled(a.id);
  const parts = (await t.post(`/api/items/${a.id}/split`, { photoIds: [b.photos[0]!.id] })).json<Item[]>();
  expect(parts.map((i) => i.salesImages?.length)).toEqual([1, undefined]);
  await t.settled(a.id);

  const objects = (await t.post(`/api/items/${a.id}/objects`)).json<Item[]>();
  expect(objects.map((i) => i.salesImages)).toEqual([undefined, undefined, undefined, undefined]);
  expect(t.files().some((f) => f.includes('_sales'))).toBe(false);

  // For one of several objects the model gets the cut-out, the overview and the label.
  const cups = await t.settled(objects[1]!.id);
  await t.draw(cups.id);
  const { images, prompt } = edit.mock.lastCall![0];
  expect(images).toHaveLength(2);
  expect(prompt).toContain('"label": "6 Zinnbecher mit Tiermotiven"');
  expect(prompt).toContain('Photo 2: overview with other things, only for context');
});
