import type { Comparable, SourceResult } from '@gc/shared';
import type { Store } from '../db.js';
import { errorMessage } from '../errors.js';
import type { PriceSource } from './types.js';

/**
 * Official eBay Browse API (active offers only; sold prices are not available to normal developer accounts).
 * Request and response shape follow eBay's published OpenAPI description buy_browse_v1_oas3.
 */
const API = 'https://api.ebay.com';
const SCOPE = 'https://api.ebay.com/oauth/api_scope';
const TIMEOUT_MS = 15_000;
const CACHE_MS = 6 * 3_600_000;

const SITES: Record<string, string> = {
  EBAY_DE: 'www.ebay.de', EBAY_AT: 'www.ebay.at', EBAY_CH: 'www.ebay.ch', EBAY_FR: 'www.ebay.fr', EBAY_IT: 'www.ebay.it',
  EBAY_ES: 'www.ebay.es', EBAY_NL: 'www.ebay.nl', EBAY_BE: 'www.ebay.be', EBAY_IE: 'www.ebay.ie', EBAY_PL: 'www.ebay.pl',
  EBAY_GB: 'www.ebay.co.uk', EBAY_US: 'www.ebay.com',
};

export function ebaySearchUrl(query: string, marketplace: string): string {
  const params = new URLSearchParams({ _nkw: query, LH_ItemCondition: '3000' });
  return `https://${SITES[marketplace] ?? 'www.ebay.com'}/sch/i.html?${params}`;
}

export function ebayApiUrl(query: string): string {
  const params = new URLSearchParams({
    q: query.replace(/[*(),]/g, ' ').replace(/\s+/g, ' ').trim(), // these characters are operators in q
    filter: 'conditions:{USED},buyingOptions:{FIXED_PRICE|AUCTION}',
    limit: '50',
  });
  return `${API}/buy/browse/v1/item_summary/search?${params}`;
}

interface Amount {
  value?: string;
  currency?: string;
}

interface ItemSummary {
  title?: string;
  itemWebUrl?: string;
  itemCreationDate?: string;
  price?: Amount;
  currentBidPrice?: Amount;
  shippingOptions?: { shippingCost?: Amount }[];
}

export interface EbayResponse {
  total?: number;
  itemSummaries?: ItemSummary[];
}

const euros = (a?: Amount) => (a?.currency === 'EUR' && Number.isFinite(Number(a.value)) ? Number(a.value) : undefined);

/** Fixed price if there is one, otherwise the current bid. Offers in other currencies are left out. */
export function mapEbayItems(res: EbayResponse): Comparable[] {
  return (res.itemSummaries ?? []).flatMap((item) => {
    const priceEur = euros(item.price) ?? euros(item.currentBidPrice);
    if (!item.title || !item.itemWebUrl?.startsWith('https://') || !priceEur) return [];
    const shipping = (item.shippingOptions ?? []).map((o) => euros(o.shippingCost)).filter((v) => v !== undefined);
    return [
      {
        source: 'ebay' as const,
        title: item.title.slice(0, 200),
        priceEur,
        ...(shipping.length > 0 && { shippingEur: Math.min(...shipping) }),
        url: item.itemWebUrl.split('?')[0]!, // drop tracking parameters
        ...(item.itemCreationDate && { listedAt: item.itemCreationDate }),
        relevant: true,
      },
    ];
  });
}

export class EbaySource implements PriceSource {
  readonly id = 'ebay' as const;
  private token?: { value: string; expiresAt: number };

  constructor(private readonly deps: { store: Store; env: NodeJS.ProcessEnv; fetch: typeof fetch; now?: () => number }) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private get configured(): boolean {
    return Boolean(this.deps.env.EBAY_CLIENT_ID && this.deps.env.EBAY_CLIENT_SECRET);
  }

  info(settings: Parameters<PriceSource['info']>[0]) {
    return {
      id: this.id,
      enabled: settings.sources.ebay.enabled,
      configured: this.configured,
      detail: this.configured ? 'Official Browse API, active offers only' : 'EBAY_CLIENT_ID and EBAY_CLIENT_SECRET are not set',
    };
  }

  async search(...[queries, settings, signal]: Parameters<PriceSource['search']>): Promise<SourceResult> {
    const { enabled, marketplace } = settings.sources.ebay;
    const usable = queries.filter((q) => q.trim()).slice(0, 2);
    const result = (status: SourceResult['status'], query: string | undefined, extra: Partial<SourceResult> = {}): SourceResult => ({
      source: this.id,
      status,
      ...(query && { query, searchUrl: ebaySearchUrl(query, marketplace) }),
      comparables: [],
      fetchedAt: new Date(this.now()).toISOString(),
      ...extra,
    });
    if (!usable[0]) return result('empty', undefined, { message: 'No search query' });
    if (!enabled) return result('disabled', usable[0]);
    if (!this.configured) {
      return result('not-configured', usable[0], { message: 'EBAY_CLIENT_ID and EBAY_CLIENT_SECRET are not set' });
    }

    let last = result('empty', usable[0]);
    for (const query of usable) {
      const key = `${marketplace}:${query.toLowerCase().replace(/\s+/g, ' ').trim()}`;
      const hit = this.deps.store.getCached<SourceResult>(this.id, key, CACHE_MS, this.now());
      if (hit) {
        last = { ...hit, fromCache: true };
      } else {
        try {
          const res = await this.request(query, marketplace, signal);
          const comparables = mapEbayItems(res);
          last = result(comparables.length ? 'ok' : 'empty', query, { totalOffers: res.total ?? comparables.length, comparables });
          this.deps.store.setCached(this.id, key, last, this.now());
        } catch (err) {
          return result('error', query, { message: errorMessage(err) });
        }
      }
      if (last.status === 'ok') break;
    }
    return last;
  }

  private async request(query: string, marketplace: string, signal: AbortSignal): Promise<EbayResponse> {
    const res = await this.deps.fetch(ebayApiUrl(query), {
      headers: {
        authorization: `Bearer ${await this.accessToken(signal)}`,
        'x-ebay-c-marketplace-id': marketplace,
        accept: 'application/json',
      },
      signal: AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), signal]),
    });
    if (res.status === 401) this.token = undefined;
    if (!res.ok) throw new Error(`eBay search failed with HTTP ${res.status}`);
    return (await res.json()) as EbayResponse;
  }

  private async accessToken(signal: AbortSignal): Promise<string> {
    if (this.token && this.token.expiresAt > this.now()) return this.token.value;
    const { EBAY_CLIENT_ID, EBAY_CLIENT_SECRET } = this.deps.env;
    const res = await this.deps.fetch(`${API}/identity/v1/oauth2/token`, {
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${EBAY_CLIENT_ID}:${EBAY_CLIENT_SECRET}`).toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ grant_type: 'client_credentials', scope: SCOPE }).toString(),
      signal: AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), signal]),
    });
    if (!res.ok) throw new Error(`eBay login failed with HTTP ${res.status}; check EBAY_CLIENT_ID and EBAY_CLIENT_SECRET`);
    const body = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!body.access_token) throw new Error('eBay login returned no access token');
    this.token = { value: body.access_token, expiresAt: this.now() + ((body.expires_in ?? 7200) - 60) * 1000 };
    return this.token.value;
  }
}
