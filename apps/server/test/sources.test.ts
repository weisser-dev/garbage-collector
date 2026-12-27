import { readFileSync } from 'node:fs';
import { DEFAULT_SETTINGS } from '@gc/shared';
import { describe, expect, it, vi } from 'vitest';
import { Store } from '../src/db.js';
import { ebayApiUrl, EbaySource, mapEbayItems } from '../src/sources/ebay.js';
import {
  BLOCK_PAUSE_MS, KleinanzeigenSource, kleinanzeigenUrl, parseListedAt, parseSearchPage, querySlug, USER_AGENT,
} from '../src/sources/kleinanzeigen.js';
import { cleanup, tempDir } from './helpers.js';

const html = readFileSync(new URL('./fixtures/kleinanzeigen-search.html', import.meta.url), 'utf8');
const emptyHtml = '<main id="srchrslt-content"><h1>0 Ergebnisse für „x“</h1></main>';
const never = new AbortController().signal;
const now = new Date('2026-12-27T10:00:00Z');

function openStore() {
  const store = new Store(tempDir());
  cleanup(() => store.close());
  return store;
}

describe('kleinanzeigen parser', () => {
  it('reads priced offers and skips wanted ads, free items, "VB" and duplicates', () => {
    const page = parseSearchPage(html, now);
    if (page.kind !== 'results') throw new Error(page.kind);
    expect(page.totalOffers).toBe(1596);
    expect(page.comparables.map((c) => [c.title, c.priceEur, c.listedAt])).toEqual([
      ['Muster Kaffeemühle Holz', 35, '2026-12-27'],
      ['Kaffeemühle Muster, seltenes Modell & Original', 1234.5, '2026-12-26'],
      ['Kaffeemühle Wandmodell', 25, '2026-12-03'],
      ['Kaffeemühle reduziert', 45, '2026-12-26'],
    ]);
    expect(page.comparables[0]!.url).toBe('https://www.kleinanzeigen.de/s-anzeige/beispiel-1/9000000001-84-1');
  });
  it('keeps nothing but title, price, date and link', () => {
    expect(JSON.stringify(parseSearchPage(html, now))).not.toMatch(/Musterstadt|Haushaltsauflösung/);
  });
  it('tells empty, blocked and unreadable pages apart', () => {
    expect(parseSearchPage(emptyHtml)).toMatchObject({ kind: 'results', totalOffers: 0, comparables: [] });
    expect(parseSearchPage('<title>Access Denied</title>').kind).toBe('blocked');
    expect(parseSearchPage('<p>Bitte löse das Captcha</p>').kind).toBe('blocked');
    expect(parseSearchPage('<p>Hallo</p>').kind).toBe('unknown');
  });
  it('uses the German calendar day', () => {
    expect(parseListedAt('Heute, 00:10', new Date('2026-12-26T23:30:00Z'))).toBe('2026-12-27');
    expect(parseListedAt('Gestern, 23:10', new Date('2027-01-01T10:00:00Z'))).toBe('2026-12-31');
    expect(parseListedAt('00000 Musterstadt', now)).toBeUndefined();
  });
  it('builds safe search urls', () => {
    expect(kleinanzeigenUrl(' Bosch  PSB 500/2 RE ')).toBe('https://www.kleinanzeigen.de/s-bosch-psb-500-2-re/k0');
    expect(querySlug('Kaffeemühle "alt"')).toBe('kaffeemühle-alt');
    expect(kleinanzeigenUrl('../a?b#c')).toBe('https://www.kleinanzeigen.de/s-a-b-c/k0');
  });
});

describe('kleinanzeigen crawl limits', () => {
  function setup(respond: (url: string) => Response) {
    let clock = 1_000_000;
    const requests: { url: string; at: number; ua: string | null }[] = [];
    const store = openStore();
    const make = () =>
      new KleinanzeigenSource({
        store,
        now: () => clock,
        sleep: async (ms) => void (clock += ms),
        fetch: async (url, init) => {
          requests.push({ url: String(url), at: clock, ua: new Headers(init?.headers).get('user-agent') });
          return respond(String(url));
        },
      });
    return { source: make(), make, requests, advance: (ms: number) => (clock += ms) };
  }

  it('sends one request at a time with the minimum delay, and none for a cached query', async () => {
    const { source, requests } = setup(() => new Response(html));
    const search = (q: string) => source.search([q, 'unused'], DEFAULT_SETTINGS, never);
    const results = await Promise.all([search('a'), search('b'), search('A '), search('c')]);
    expect(requests.map((r) => r.url.slice(-6))).toEqual(['-a/k0', '-b/k0', '-c/k0'].map((s) => s.padStart(6, 's').slice(-6)));
    expect(requests[1]!.at - requests[0]!.at).toBeGreaterThanOrEqual(4000);
    expect(requests[2]!.at - requests[1]!.at).toBeGreaterThanOrEqual(4000);
    expect(results[2]).toMatchObject({ status: 'ok', fromCache: true });
    expect(requests[0]!.ua).toBe(USER_AGENT);
  });

  it('tries the second query only when the first has no results', async () => {
    const { source, requests } = setup((url) => new Response(url.includes('s-a/') ? emptyHtml : html));
    const result = await source.search(['a', 'b', 'c'], DEFAULT_SETTINGS, never);
    expect(requests).toHaveLength(2);
    expect(result).toMatchObject({ status: 'ok', query: 'b' });
  });

  it.each([
    ['403', () => new Response('', { status: 403 })],
    ['429', () => new Response('', { status: 429 })],
    ['captcha page', () => new Response('<title>Captcha</title>')],
  ])('stops for 30 minutes after a %s, also across a restart', async (_name, respond) => {
    const { source, make, requests, advance } = setup(respond);
    expect((await source.search(['a', 'b'], DEFAULT_SETTINGS, never)).status).toBe('blocked');
    const again = await make().search(['z'], DEFAULT_SETTINGS, never);
    expect(again).toMatchObject({ status: 'blocked', searchUrl: 'https://www.kleinanzeigen.de/s-z/k0' });
    expect(requests).toHaveLength(1);
    advance(BLOCK_PAUSE_MS + 1);
    await source.search(['z'], DEFAULT_SETTINGS, never);
    expect(requests).toHaveLength(2);
  });

  it('does not send anything when disabled', async () => {
    const { source, requests } = setup(() => new Response(html));
    const off = structuredClone(DEFAULT_SETTINGS);
    off.sources.kleinanzeigen.enabled = false;
    expect((await source.search(['a'], off, never)).status).toBe('disabled');
    expect(requests).toHaveLength(0);
  });
});

describe('ebay', () => {
  const response = {
    total: 312,
    itemSummaries: [
      {
        title: 'Fixed', itemWebUrl: 'https://www.ebay.de/itm/1?hash=x', price: { value: '39.90', currency: 'EUR' },
        shippingOptions: [{ shippingCost: { value: '6.49', currency: 'EUR' } }, { shippingCost: { value: '4.99', currency: 'EUR' } }],
        itemCreationDate: '2026-12-01T10:00:00.000Z', buyingOptions: ['FIXED_PRICE'],
      },
      { title: 'Auction', itemWebUrl: 'https://www.ebay.de/itm/2', currentBidPrice: { value: '12.50', currency: 'EUR' }, buyingOptions: ['AUCTION'] },
      { title: 'Dollar', itemWebUrl: 'https://www.ebay.de/itm/3', price: { value: '10', currency: 'USD' } },
      { title: 'No price', itemWebUrl: 'https://www.ebay.de/itm/4' },
    ],
  };

  it('maps fixed prices and current bids in EUR', () => {
    expect(mapEbayItems(response)).toEqual([
      { source: 'ebay', title: 'Fixed', priceEur: 39.9, shippingEur: 4.99, url: 'https://www.ebay.de/itm/1', listedAt: '2026-12-01T10:00:00.000Z', relevant: true },
      { source: 'ebay', title: 'Auction', priceEur: 12.5, url: 'https://www.ebay.de/itm/2', relevant: true },
    ]);
  });

  it('logs in once, sends the marketplace and the filter, and caches', async () => {
    const calls: [string, RequestInit][] = [];
    const source = new EbaySource({
      store: openStore(),
      env: { EBAY_CLIENT_ID: 'id', EBAY_CLIENT_SECRET: 'secret' },
      fetch: async (url, init) => {
        calls.push([String(url), init!]);
        return Response.json(String(url).includes('oauth2') ? { access_token: 'tok', expires_in: 7200 } : response);
      },
    });
    expect(await source.search(['bosch psb'], DEFAULT_SETTINGS, never)).toMatchObject({ status: 'ok', totalOffers: 312 });
    await source.search(['anderes'], DEFAULT_SETTINGS, never);
    expect(await source.search(['Bosch  PSB'], DEFAULT_SETTINGS, never)).toMatchObject({ fromCache: true });
    expect(calls).toHaveLength(3);
    expect(calls[0]![1].body).toBe('grant_type=client_credentials&scope=https%3A%2F%2Fapi.ebay.com%2Foauth%2Fapi_scope');
    expect(new Headers(calls[0]![1].headers).get('authorization')).toBe('Basic aWQ6c2VjcmV0');
    const headers = new Headers(calls[1]![1].headers);
    expect([headers.get('authorization'), headers.get('x-ebay-c-marketplace-id')]).toEqual(['Bearer tok', 'EBAY_DE']);
    expect(new URL(ebayApiUrl('a (b)')).searchParams.get('filter')).toBe('conditions:{USED},buyingOptions:{FIXED_PRICE|AUCTION}');
  });

  it('is not-configured without keys and sends nothing', async () => {
    const fetchMock = vi.fn();
    const source = new EbaySource({ store: openStore(), env: {}, fetch: fetchMock });
    expect(await source.search(['a'], DEFAULT_SETTINGS, never)).toMatchObject({ status: 'not-configured', searchUrl: expect.stringContaining('ebay.de') });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports a failed login without the secret', async () => {
    const source = new EbaySource({
      store: openStore(), env: { EBAY_CLIENT_ID: 'id', EBAY_CLIENT_SECRET: 'topsecret' },
      fetch: async () => new Response('', { status: 401 }),
    });
    const result = await source.search(['a'], DEFAULT_SETTINGS, never);
    expect(result.status).toBe('error');
    expect(JSON.stringify(result)).not.toContain('topsecret');
  });
});
