import type { Item } from '@gc/shared';
import { expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/db.js';
import type { JsonRequest, Provider } from '../src/providers/types.js';
import { cleanup, sourceResult, tempDir } from './helpers.js';

const item = (id: string, name: string | undefined, categoryId?: 'books'): Item => ({
  id, batchId: 'b', createdAt: '2026-01-01', updatedAt: '2026-01-01', status: name ? 'done' : 'error', originalName: 'a.jpg', imageUrl: '',
  thumbUrl: '', photos: [], checkAnswers: {}, sources: [sourceResult([31])], manual: [],
  ...(name && { identification: {
    name, category: 'Deko', ...(categoryId && { categoryId }), condition: 'used' as const, conditionNotes: { de: '', en: '' },
    summary: { de: '', en: '' }, searchQueries: ['x'], confidence: 0.9, checks: [],
  } }),
});

async function start(items: Item[], runJson?: (req: JsonRequest) => unknown) {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  store.insert(items.map((i) => ({ item: i, aiExcluded: {}, overrides: {} })));
  store.close();
  const fake: Provider = {
    id: 'ollama', supportsVision: true, availability: async () => ({ available: true }), runJson: async (req) => runJson!(req),
  };
  const app = await buildApp(loadConfig({ GC_DATA_DIR: dataDir, GC_WEB_DIR: '/nonexistent' }), {
    sources: [], providers: [fake], fetch: async () => { throw new Error('no network in tests'); },
  });
  cleanup(() => app.close());
  await app.inject({ method: 'PUT', url: '/api/settings', payload: { ai: { text: { provider: runJson ? 'ollama' : 'mock' } } } });
  const assign = () => app.inject({ method: 'POST', url: '/api/categories/assign' });
  const get = async (id: string) => (await app.inject(`/api/items/${id}`)).json<Item>();
  return { app, assign, get };
}

it('gives a category to items without one and changes nothing else', async () => {
  const t = await start([item('cup', 'Zinnbecher'), item('book', 'Roman', 'books'), item('blur', undefined)]);
  const before = await t.get('cup');
  expect((await t.assign()).json()).toEqual({ assigned: 1 });
  expect(await t.get('cup')).toEqual({ ...before, updatedAt: expect.any(String), identification: { ...before.identification, categoryId: 'metalware' } });
  expect((await t.assign()).json()).toEqual({ assigned: 0 });

  const rows = (await t.app.inject('/api/export.csv')).body.trim().split('\r\n').map((l) => l.split(','));
  const at = rows[0]!.indexOf('category_id');
  expect(rows[0]![at + 1]).toBe('category_label_de');
  expect(rows.slice(1).map((r) => r.slice(at, at + 2)).sort()).toEqual([['', ''], ['books', 'Bücher'], ['metalware', '"Zinn']]);

  const patch = (categoryId: string) => t.app.inject({ method: 'PATCH', url: '/api/items/cup', payload: { identification: { categoryId } } });
  expect((await patch('decoration')).json()).toMatchObject({ status: 'done', identification: { categoryId: 'decoration' } });
  expect((await patch('Deko')).statusCode).toBe(400);
});

it('asks for many items at once, and leaves those of a failed call for the next time', async () => {
  const sizes: number[] = [];
  let fail = true;
  const t = await start(Array.from({ length: 90 }, (_, i) => item(`i${i}`, `Ding ${i}`)), (req) => {
    const items = JSON.parse(req.prompt) as { id: number; name: string }[];
    sizes.push(items.length);
    if (items.length === 10 && fail) return { items: [{ id: 0, categoryId: 'nonsense' }] };
    return { items: [...items.map(({ id }) => ({ id, categoryId: 'toys' })), { id: 0, categoryId: 'other' }, { id: 999, categoryId: 'other' }] };
  });
  expect((await t.assign()).json()).toEqual({ assigned: 80 });
  expect(sizes.sort((a, b) => a - b)).toEqual([10, 40, 40]);
  fail = false;
  expect((await t.assign()).json()).toEqual({ assigned: 10 });
  expect((await t.get('i0')).identification!.categoryId).toBe('toys');
});

it('reports the error when nothing worked', async () => {
  const t = await start([item('a', 'Ding')], () => ({ wrong: true }));
  const res = await t.assign();
  expect([res.statusCode, res.json().error.code]).toEqual([502, 'provider_invalid_output']);
});
