import { setTimeout as sleep } from 'node:timers/promises';
import type { Comparable, SourceResult } from '@gc/shared';
import * as cheerio from 'cheerio';
import type { Store } from '../db.js';
import { errorMessage } from '../errors.js';
import { MIN_CRAWL_DELAY_MS } from '../settings.js';
import type { PriceSource } from './types.js';

/**
 * Reads public Kleinanzeigen search result pages.
 *
 * This conflicts with the site's terms of use; whoever runs the app decides whether to enable it (see README).
 * Limits that are built in on purpose:
 *  - no login, only the first public result page, one request per lookup (a second one only
 *    when the first is empty); an item needs one lookup, a set two when its pieces are priced as well
 *  - one request at a time for the whole server, with a minimum delay in between, and a cache per query
 *  - it says what it is in the User-Agent and does not work around blocks: after a 403, 429 or captcha page it
 *    stops for 30 minutes
 *  - it keeps title, price, date and link, and nothing about the seller
 */
const ORIGIN = 'https://www.kleinanzeigen.de';
export const USER_AGENT = 'garbage-collector/0.1 (self-hosted appraisal app; one or two searches per item)';
export const BLOCK_PAUSE_MS = 30 * 60_000;
const TIMEOUT_MS = 15_000;
const STATE_KEY = 'kleinanzeigen.state';

interface CrawlState {
  lastRequestAt: number;
  blockedUntil: number;
}

/** "Bosch PSB 500/2 RE" -> "bosch-psb-500-2-re". Umlauts stay. Also the cache key. */
export function querySlug(query: string): string {
  return query
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
}

export const kleinanzeigenUrl = (query: string) => `${ORIGIN}/s-${encodeURIComponent(querySlug(query))}/k0`;

const parseEuro = (text: string) => Number(text.replace(/\./g, '').replace(',', '.'));

/** "Heute, 13:29", "Gestern, 15:15" or "12.12.2026" -> "2026-12-26" (German calendar day). */
export function parseListedAt(text: string, now: Date): string | undefined {
  const absolute = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(text);
  if (absolute) return `${absolute[3]}-${absolute[2]}-${absolute[1]}`;
  const relative = /^(Heute|Gestern)\b/.exec(text);
  if (!relative) return undefined;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(now);
  if (relative[1] === 'Heute') return today;
  return new Date(Date.parse(`${today}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

export type ParsedPage =
  | { kind: 'results'; totalOffers: number; comparables: Comparable[] }
  | { kind: 'blocked' }
  | { kind: 'unknown' };

export function parseSearchPage(html: string, now = new Date()): ParsedPage {
  const $ = cheerio.load(html);
  $('script, style, svg').remove();

  const seen = new Set<string>();
  const comparables: Comparable[] = [];
  const articles = $('article[data-adid]');
  articles.each((_, el) => {
    const article = $(el);
    const id = article.attr('data-adid') ?? '';
    const href = article.attr('data-href') ?? '';
    if (!id || seen.has(id) || !href.startsWith('/s-anzeige/')) return;
    seen.add(id);

    const title = article.find('h2, h3').first().text().replace(/\s+/g, ' ').trim();
    // Prices, dates and badges are the complete text of an element; the description never is, because
    // it is a sentence. Matching whole leaf texts keeps a "50 €" inside the description out.
    const leaves = article
      .find('p, span, div')
      .filter((_i, node) => $(node).children().length === 0 && $(node).closest('h2, h3, s, del, .line-through').length === 0)
      .map((_i, node) => $(node).text().replace(/\s+/g, ' ').trim())
      .get();

    if (leaves.includes('Gesuch') || /^(suche\b|gesucht\b|\[?suche\]?:)/i.test(title)) return;
    const price = leaves.map((t) => /^(\d[\d.]*(?:,\d{1,2})?) €(?: VB)?$/.exec(t)?.[1]).find(Boolean);
    const priceEur = price ? parseEuro(price) : 0;
    if (!title || !(priceEur > 0)) return; // "VB" only, "Zu verschenken", "Zu tauschen"

    const listedAt = leaves.map((t) => parseListedAt(t, now)).find(Boolean);
    comparables.push({
      source: 'kleinanzeigen',
      title: title.slice(0, 200),
      priceEur,
      url: ORIGIN + href,
      ...(listedAt && { listedAt }),
      relevant: true,
    });
  });

  const text = $('body').text().replace(/\s+/g, ' ');
  if (articles.length === 0 && $('#srchrslt-content').length === 0) {
    return /captcha|ungewöhnliche|nicht verfügbar für deine IP|IP-Bereich|zugriff (?:verweigert|gesperrt)|access denied|are you (?:a )?human|robot/i.test(
      `${$('title').text()} ${text}`,
    )
      ? { kind: 'blocked' }
      : { kind: 'unknown' };
  }
  const count = /\bvon ([\d.]+) Ergebnis/.exec(text) ?? /(?:^|\s)([\d.]+) Ergebnis/.exec(text);
  return { kind: 'results', totalOffers: count ? parseEuro(count[1]!) : articles.length, comparables };
}

interface Deps {
  store: Store;
  fetch: typeof fetch;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<unknown>;
}

export class KleinanzeigenSource implements PriceSource {
  readonly id = 'kleinanzeigen' as const;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<unknown>;

  constructor(private readonly deps: Deps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms, signal) => sleep(ms, undefined, { signal }));
  }

  info(settings: Parameters<PriceSource['info']>[0]) {
    const { blockedUntil } = this.state();
    return {
      id: this.id,
      enabled: settings.sources.kleinanzeigen.enabled,
      configured: true,
      detail:
        blockedUntil > this.now()
          ? `Blocked by the site, paused until ${new Date(blockedUntil).toISOString()}`
          : 'Reads public search result pages, which conflicts with the terms of use of the site',
    };
  }

  async search(...[queries, settings, signal]: Parameters<PriceSource['search']>): Promise<SourceResult> {
    const usable = queries.filter((q) => querySlug(q)).slice(0, 2);
    if (!usable[0]) return this.result('empty', undefined, { message: 'No search query' });
    if (!settings.sources.kleinanzeigen.enabled) return this.result('disabled', usable[0]);

    let result = await this.searchOne(usable[0], settings.sources.kleinanzeigen, signal);
    if (result.status === 'empty' && usable[1]) {
      result = await this.searchOne(usable[1], settings.sources.kleinanzeigen, signal);
    }
    return result;
  }

  private state(): CrawlState {
    return this.deps.store.getKv<CrawlState>(STATE_KEY) ?? { lastRequestAt: 0, blockedUntil: 0 };
  }

  private result(status: SourceResult['status'], query?: string, extra: Partial<SourceResult> = {}): SourceResult {
    return {
      source: this.id,
      status,
      ...(query && { query, searchUrl: kleinanzeigenUrl(query) }),
      comparables: [],
      fetchedAt: new Date(this.now()).toISOString(),
      ...extra,
    };
  }

  private cached(query: string, cacheHours: number): SourceResult | undefined {
    const hit = this.deps.store.getCached<SourceResult>(this.id, querySlug(query), cacheHours * 3_600_000, this.now());
    return hit && { ...hit, query, fromCache: true };
  }

  private searchOne(query: string, cfg: { minDelayMs: number; cacheHours: number }, signal: AbortSignal): Promise<SourceResult> {
    const hit = this.cached(query, cfg.cacheHours);
    if (hit) return Promise.resolve(hit);
    // Single flight: every request of this process waits for the one before it.
    const turn = this.queue.then(() => this.request(query, cfg, signal));
    this.queue = turn.catch(() => {});
    return turn;
  }

  private async request(query: string, cfg: { minDelayMs: number; cacheHours: number }, signal: AbortSignal): Promise<SourceResult> {
    try {
      const hit = this.cached(query, cfg.cacheHours); // the request before this one may have asked the same
      if (hit) return hit;
      const state = this.state();
      if (state.blockedUntil > this.now()) return this.blocked(query, state.blockedUntil);

      const wait = state.lastRequestAt + Math.max(cfg.minDelayMs, MIN_CRAWL_DELAY_MS) - this.now();
      if (wait > 0) await this.sleep(wait, signal);
      signal.throwIfAborted();
      this.deps.store.setKv(STATE_KEY, { lastRequestAt: this.now(), blockedUntil: 0 } satisfies CrawlState);

      const res = await this.deps.fetch(kleinanzeigenUrl(query), {
        headers: { 'user-agent': USER_AGENT, accept: 'text/html', 'accept-language': 'de-DE,de' },
        signal: AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), signal]),
      });
      const html = await res.text();
      if (res.status === 403 || res.status === 429) return this.block(query);
      if (!res.ok) return this.result('error', query, { message: `Kleinanzeigen answered with HTTP ${res.status}` });

      const page = parseSearchPage(html, new Date(this.now()));
      if (page.kind === 'blocked') return this.block(query);
      if (page.kind === 'unknown') {
        return this.result('error', query, { message: 'The result page could not be read; its markup may have changed' });
      }
      const result = this.result(page.comparables.length ? 'ok' : 'empty', query, {
        totalOffers: page.totalOffers,
        comparables: page.comparables,
      });
      this.deps.store.setCached(this.id, querySlug(query), result, this.now());
      return result;
    } catch (err) {
      return this.result('error', query, { message: `Kleinanzeigen could not be reached: ${errorMessage(err)}` });
    }
  }

  private block(query: string): SourceResult {
    const blockedUntil = this.now() + BLOCK_PAUSE_MS;
    this.deps.store.setKv(STATE_KEY, { lastRequestAt: this.now(), blockedUntil } satisfies CrawlState);
    return this.blocked(query, blockedUntil);
  }

  private blocked(query: string, until: number): SourceResult {
    return this.result('blocked', query, {
      message: `Kleinanzeigen refused the request. No further requests until ${new Date(until).toISOString()}; open the search link and enter the prices by hand.`,
    });
  }
}
