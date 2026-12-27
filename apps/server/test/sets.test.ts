import { type Comparable, DEFAULT_SETTINGS, type Item, type SourceResult } from '@gc/shared';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { type ItemRecord, Store } from '../src/db.js';
import { statedPieces, type Wanted, wantedOffer, wrongQuantity } from '../src/lots.js';
import type { JsonRequest, Provider } from '../src/providers/types.js';
import { evaluate, type ValuationInput } from '../src/valuation.js';
import { cleanup, comparable, sourceResult, tempDir } from './helpers.js';

describe('quantity in a title', () => {
  it.each([
    ['6 Zinnbecher mit Hirsch', 6], ['6x Zinnbecher', 6], ['Zinnbecher 6 Stück', 6], ['Zinnbecher 6er Set', 6], ['Zinnbecher 6er-Set', 6],
    ['Set 6 Zinnbecher', 6], ['Set von 4 Gläsern', 4], ['Sechs alte Becher', 6], ['Kaffeeservice 21-teilig', 21], ['Service 21 tlg.', 21],
    ['Lexikon Band 1-6', 6], ['Lexikon Bd. 3 bis 7', 5], ['Lexikon Band 3', 1], ['Ein alter Zinnbecher', 1], ['1 Zinnbecher', 1],
  ])('%s: %i', (title, count) => expect(statedPieces(title)).toBe(count));
  it.each([
    'Zinnbecher mit Hirsch', 'Zinnbecher 12 cm', '12 cm hoher Becher', 'Zinnbecher 0,2 Liter', 'Becher um 1960', 'Bosch PSB 500 RE',
    'Tasse mit Untertasse 2-teilig', 'Lexikon Band 1, 2 und 3', 'Kaffeeservice für 12 Personen', '10 Mark Münze', 'Becher 6 x 8 cm', 'Einmalig schön',
  ])('says nothing in "%s"', (title) => expect(statedPieces(title)).toBeUndefined());

  const set: Wanted = { offer: 'set', pieces: 6 };
  const piece: Wanted = { offer: 'piece', ofSetOf: 6, query: 'zinnbecher' };
  it.each([
    // title, wrong for the set, wrong for one piece
    ['1 Zinnbecher', true, false], ['2 Zinnbecher', true, true], ['6 Zinnbecher', false, true], ['12 Zinnbecher', false, true],
    ['6 Zinnbecher, je Stück', true, false], ['Zinnbecher', false, false], ['Konvolut Zinnbecher', false, true], ['5 Zinnbecher', false, true],
  ])('%s', (title, forSet, forPiece) => {
    expect([wrongQuantity(title, set), wrongQuantity(title, piece)]).toEqual([forSet, forPiece]);
    expect(wrongQuantity(title, { offer: 'single' })).toBe(false);
  });

  it('takes items without a kind as single, except for a lot the finder saw', () => {
    const focus = { pieces: 6 } as NonNullable<Item['focus']>;
    expect(wantedOffer({}, undefined)).toEqual({ offer: 'single' });
    expect(wantedOffer({}, focus)).toEqual({ offer: 'set', pieces: 6 });
    expect(wantedOffer({ kind: 'single', pieces: 1 }, focus)).toEqual({ offer: 'single' });
    expect(wantedOffer({ kind: 'set', pieces: 5 }, focus)).toEqual({ offer: 'set', pieces: 5 });
  });
});

describe('set comparison', () => {
  const value = (lot: number[], piece: number[], extra: Partial<ValuationInput> = {}, pieces = 6) =>
    evaluate({
      sources: [sourceResult(lot)], manual: [], aiExcluded: {}, overrides: {}, settings: DEFAULT_SETTINGS,
      set: { pieces, pieceSources: [sourceResult(piece)], aiExcluded: {}, overrides: {} }, ...extra,
    }).valuation;

  it('says which way brings more', () => {
    expect(value([31, 40], [11, 15]).setComparison).toEqual({
      pieces: 6, setPriceEur: 30, piecePriceEur: 10, piecesTotalEur: 60, pieceComparableCount: 2, better: 'pieces', pieceBelowThreshold: true,
    });
    expect(value([101], [6]).setComparison).toMatchObject({ setPriceEur: 100, piecesTotalEur: 30, better: 'set' });
    expect(value([61], [11]).setComparison).toMatchObject({ setPriceEur: 60, piecesTotalEur: 60, better: 'similar' });
    expect(value([61], [41]).setComparison).toMatchObject({ pieceBelowThreshold: false });
  });
  it('needs 15 % and 3 EUR, in both directions', () => {
    const better = (lot: number, piece: number, pieces: number) => value([lot + 1], [piece + 1], {}, pieces).setComparison!.better;
    expect([better(100, 57, 2), better(100, 57.5, 2)]).toEqual(['similar', 'pieces']); // 14 and 15 %
    expect([better(114, 50, 2), better(115, 50, 2)]).toEqual(['similar', 'set']);
    expect([better(10, 6, 2), better(10, 6.5, 2)]).toEqual(['similar', 'pieces']); // 2 and 3 EUR
  });
  it('is unknown without a price on either side', () => {
    expect(value([31], []).setComparison).toEqual({ pieces: 6, setPriceEur: 30, pieceComparableCount: 0, better: 'unknown' });
    expect(value([], [11]).setComparison).toMatchObject({ setPriceEur: 0, piecePriceEur: 10, better: 'unknown' });
  });
  it('leaves the verdict to the set, and uses the threshold with shipping for the piece', () => {
    expect(value([31], [2])).toMatchObject({ verdict: 'green', realisticPriceEur: 30, setComparison: { pieceBelowThreshold: true } });
    const seller = { settings: { ...DEFAULT_SETTINGS, shippingPaidBy: 'seller' as const } };
    expect([value([31], [18]), value([31], [18], seller)].map((v) => v.setComparison!.pieceBelowThreshold)).toEqual([false, true]);
  });
  it('applies answered checks to both sides and manual prices to the set only', () => {
    const checks = [{ id: 'c', question: { de: '', en: '' }, ifNo: 'discount' as const, discountPct: 50 }];
    expect(value([61], [11], { checks, checkAnswers: { c: 'no' } }).setComparison).toMatchObject({ setPriceEur: 30, piecePriceEur: 5, better: 'similar' });
    const manual = [{ source: 'ebay' as const, minPriceEur: 5, offerCount: 1 }];
    expect(value([6], [11], { manual }).setComparison).toMatchObject({ setPriceEur: 4, piecePriceEur: 10 });
  });
});

// --- Over HTTP ---------------------------------------------------------------------------------------------------------

const MOCK = { provider: 'mock' };
type Ads = Record<string, [title: string, price: number][]>;

async function start(ads: Ads, opts: { dataDir?: string; ai?: object; relevance?: (req: JsonRequest) => unknown } = {}) {
  const search = vi.fn(async ([query]: string[]): Promise<SourceResult> => {
    const comparables: Comparable[] = (ads[query!] ?? []).map(([title, price]) => comparable(price, { title, url: `https://x.test/${title}` }));
    return sourceResult([], { query, comparables, status: comparables.length ? 'ok' : 'empty' });
  });
  const judge: Provider = {
    id: 'ollama', supportsVision: true, availability: async () => ({ available: true }),
    runJson: async (req) => opts.relevance?.(req) ?? { results: [] },
  };
  const app = await buildApp(loadConfig({ GC_DATA_DIR: opts.dataDir ?? tempDir(), GC_WEB_DIR: '/nonexistent' }), {
    sources: [{ id: 'kleinanzeigen', info: () => ({ id: 'kleinanzeigen', enabled: true, configured: true }), search }],
    providers: [judge],
    fetch: async () => { throw new Error('no network in tests'); },
  });
  cleanup(() => app.close());
  await app.inject({ method: 'PUT', url: '/api/settings', payload: { ai: {
    identify: { provider: 'mock', model: 'mock-set' }, escalation: { to: MOCK }, grouping: MOCK, objects: MOCK, text: MOCK,
    relevance: opts.relevance ? { provider: 'ollama' } : MOCK, ...opts.ai,
  } } });
  const settled = (id: string) => vi.waitFor(async () => {
    const item = (await app.inject(`/api/items/${id}`)).json<Item>();
    if (item.status !== 'done') throw new Error(item.status);
    return item;
  }, 5000);
  const upload = async () => {
    const form = new FormData();
    const data = await sharp({ create: { width: 60, height: 40, channels: 3, background: '#888888' } }).jpeg().toBuffer();
    form.append('images', new Blob([new Uint8Array(data)]), 'a.jpg');
    const req = new Request('http://x/', { method: 'POST', body: form });
    const res = await app.inject({
      method: 'POST', url: '/api/items',
      headers: { 'content-type': req.headers.get('content-type')! }, payload: Buffer.from(await req.arrayBuffer()),
    });
    return settled(res.json<Item[]>()[0]!.id);
  };
  const patch = async (id: string, payload: object) => app.inject({ method: 'PATCH', url: `/api/items/${id}`, payload });
  const queries = () => search.mock.calls.map(([q]) => q[0]);
  return { app, search, queries, upload, settled, patch };
}

const SET = '6 zinnbecher set';
const PIECE = 'zinnbecher tiermotiv';
const ADS: Ads = {
  [SET]: [['6 Zinnbecher', 31], ['Zinnbecher Set komplett', 45], ['1 Zinnbecher Hirsch', 4]],
  [PIECE]: [['Zinnbecher Hirsch', 11], ['Zinnbecher Reh', 12], ['6 Zinnbecher', 9]],
};

it('looks up one piece of a set and compares, without mixing the two', async () => {
  const t = await start(ADS);
  const item = await t.upload();
  expect(t.queries()).toEqual([SET, PIECE]);
  expect(item.identification).toMatchObject({ kind: 'set', pieces: 6 });
  const flags = (sources: SourceResult[]) => sources[0]!.comparables.map((c) => [c.title, c.excludedReason ?? 'ok']);
  expect(flags(item.sources)).toEqual([['6 Zinnbecher', 'ok'], ['Zinnbecher Set komplett', 'ok'], ['1 Zinnbecher Hirsch', 'different-item']]);
  expect(flags(item.pieceSources!)).toEqual([['Zinnbecher Hirsch', 'ok'], ['Zinnbecher Reh', 'ok'], ['6 Zinnbecher', 'different-item']]);
  expect(item.valuation).toMatchObject({
    realisticPriceEur: 30, verdict: 'green',
    setComparison: { pieces: 6, setPriceEur: 30, piecePriceEur: 10, piecesTotalEur: 60, better: 'pieces', pieceBelowThreshold: true },
  });

  const [head, row] = (await t.app.inject('/api/export.csv')).body.trim().split('\r\n')
    .map((l) => l.replace('"Zinn, Messing & Kupfer"', 'metal').split(',')) as [string[], string[]];
  const cell = (name: string) => row[head.indexOf(name)];
  expect(['kind', 'pieces', 'piece_price_eur', 'pieces_total_eur', 'better'].map(cell)).toEqual(['set', '6', '10', '60', 'pieces']);
  const { listing } = (await t.app.inject({ method: 'POST', url: `/api/items/${item.id}/listing`, payload: {} })).json<Item>();
  expect(listing).toMatchObject({ title: '6 Zinnbecher mit Tiermotiven', priceEur: 30 });
});

it('makes no second lookup for a single thing', async () => {
  const t = await start({});
  const { id } = await t.upload();
  await t.patch(id, { identification: { kind: 'single', searchQueries: ['becher'] } });
  const item = await t.settled(id);
  expect(t.queries()).toEqual([SET, PIECE, 'becher']);
  expect(item.identification).toMatchObject({ kind: 'single', pieces: 1 });
  expect(item).not.toHaveProperty('pieceSources');
  expect(item.valuation).not.toHaveProperty('setComparison');
});

it('asks the model about each side with its own instructions', async () => {
  const asked: { system: string; titles: string[] }[] = [];
  const t = await start(ADS, {
    relevance: (req) => {
      const { listings } = JSON.parse(req.prompt) as { listings: { title: string }[] };
      asked.push({ system: req.system, titles: listings.map((l) => l.title) });
      // Calls the single cup defective: the stated quantity still wins.
      return { results: [{ index: asked.length === 1 ? 2 : 1, reason: 'defective' }] };
    },
  });
  const item = await t.upload();
  expect(asked.map((a) => a.system.includes('The item is a SET'))).toEqual([true, false]);
  expect(asked.map((a) => a.system.includes('exactly one such piece'))).toEqual([false, true]);
  expect(asked[1]!.titles).toEqual(ADS[PIECE]!.map(([title]) => title));
  expect(item.sources[0]!.comparables[2]!.excludedReason).toBe('different-item');
  expect(item.pieceSources![0]!.comparables[1]!.excludedReason).toBe('defective');
});

it('keeps the sides apart even when the relevance check fails', async () => {
  const t = await start(ADS, { relevance: () => { throw new Error('boom'); } });
  const item = await t.upload();
  expect(item.pieceSources![0]!.message).toContain('not checked');
  expect(item.valuation!.setComparison).toMatchObject({ setPriceEur: 30, piecePriceEur: 10 });
});

it('recomputes on patches, and looks up again only when it has to', async () => {
  const t = await start({ ...ADS, neu: [['Neuer Becher', 3]] });
  const { id } = await t.upload();
  const patched = async (payload: object) => (await t.patch(id, payload)).json<Item>();
  const comparison = (item: Item) => item.valuation!.setComparison;

  const four = await patched({ identification: { pieces: 3 } });
  expect([four.status, comparison(four)]).toEqual(['done', expect.objectContaining({ pieces: 3, piecesTotalEur: 30, better: 'similar' })]);
  await patched({ identification: { pieces: 6 } });
  await t.app.inject({ method: 'PUT', url: '/api/settings', payload: { undercutEur: 2 } });
  expect(comparison(await t.settled(id))).toMatchObject({ setPriceEur: 29, piecePriceEur: 9 });
  await t.app.inject({ method: 'PUT', url: '/api/settings', payload: { undercutEur: 1 } });
  await patched({ identification: { name: 'Becher', pieceSearchQueries: [PIECE, 'zinnbecher'] } }); // unchanged queries
  expect(t.queries()).toEqual([SET, PIECE]);

  // Excluding a single cup by url.
  const url = 'https://x.test/Zinnbecher Hirsch';
  expect(comparison(await patched({ comparableOverrides: [{ url, relevant: false }] }))).toMatchObject({ piecePriceEur: 11 });
  expect(comparison(await patched({ comparableOverrides: [{ url, relevant: true }] }))).toMatchObject({ piecePriceEur: 10 });

  // The same ad is in both searches. Off and on again concerns the set; it never becomes a single cup.
  const both = 'https://x.test/6 Zinnbecher';
  const off = await patched({ comparableOverrides: [{ url: both, relevant: false }] });
  expect(comparison(off)).toMatchObject({ setPriceEur: 44, piecePriceEur: 10 });
  const on = await patched({ comparableOverrides: [{ url: both, relevant: true }] });
  expect(comparison(on)).toMatchObject({ setPriceEur: 30, piecePriceEur: 10 });

  // New queries for one piece: only that lookup runs, the price of the set stays visible.
  const looking = await patched({ identification: { pieceSearchQueries: ['neu'] } });
  expect(looking).toMatchObject({ status: 'pricing', valuation: { realisticPriceEur: 30 }, sources: [{ query: SET }] });
  expect(looking).not.toHaveProperty('pieceSources');
  expect(comparison(looking)).toBeUndefined();
  expect(comparison(await t.settled(id))).toMatchObject({ piecePriceEur: 2, piecesTotalEur: 12, better: 'set' });
  expect(t.queries()).toEqual([SET, PIECE, 'neu']);

  // Without queries there is nothing to compare; retry starts over.
  expect((await patched({ identification: { pieceSearchQueries: [] } })).valuation).not.toHaveProperty('setComparison');
  expect(t.queries()).toHaveLength(3);
  expect((await t.app.inject({ method: 'POST', url: `/api/items/${id}/retry` })).json()).not.toHaveProperty('pieceSources');
  expect(comparison(await t.settled(id))).toMatchObject({ better: 'pieces' });
  expect((await t.patch(id, { identification: { pieces: 0 } })).statusCode).toBe(400);
  expect((await t.patch(id, { identification: { kind: 'lot' } })).statusCode).toBe(400);
});

it('loads items from before sets as single things', async () => {
  const dataDir = tempDir();
  const store = new Store(dataDir);
  const { kind: _k, pieces: _p, pieceSearchQueries: _q, ...identification } = {
    name: 'Alt', category: '', condition: 'used' as const, conditionNotes: { de: '', en: '' }, summary: { de: '', en: '' },
    searchQueries: ['alt'], confidence: 0.9, checks: [], kind: 0, pieces: 0, pieceSearchQueries: 0,
  };
  const item: Item = {
    id: 'old', batchId: 'b', createdAt: '2026-01-01', updatedAt: '2026-01-01', status: 'done', originalName: 'a.jpg', imageUrl: '/media/a',
    thumbUrl: '/media/a', photos: [], checkAnswers: {}, identification, sources: [sourceResult([31])], manual: [],
  };
  store.insert([{ item, aiExcluded: {}, overrides: {} } satisfies ItemRecord]);
  store.close();

  const t = await start({ s: [['6 Becher', 21]], p: [['Becher', 11]] }, { dataDir });
  const patched = (await t.patch('old', { checkAnswers: {} })).json<Item>();
  expect(patched).toMatchObject({ status: 'done', valuation: { realisticPriceEur: 30 } });
  expect(patched.valuation).not.toHaveProperty('setComparison');
  expect((await t.app.inject('/api/export.csv')).body).toContain(',single,1,');
  // The user can declare it a set.
  await t.patch('old', { identification: { kind: 'set', pieces: 6, searchQueries: ['s'], pieceSearchQueries: ['p'] } });
  expect((await t.settled('old')).valuation!.setComparison).toMatchObject({ setPriceEur: 20, piecesTotalEur: 60, better: 'pieces' });
});
