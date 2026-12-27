/**
 * Contract between the server (apps/server) and the PWA (apps/web).
 * Both sides import these types; change them here first.
 *
 * HTTP API (all JSON unless noted, base path /api):
 *   GET    /api/health                     -> { ok: true, version: string }
 *   GET    /api/settings                   -> Settings
 *   PUT    /api/settings                   (body: Partial<Settings>, deep-merged) -> Settings
 *   GET    /api/providers                  -> ProviderInfo[]   (what is installed / configured on this host)
 *   GET    /api/sources                    -> SourceInfo[]     (price sources and whether they can run)
 *   POST   /api/items                      multipart/form-data, field "images" repeated, optional field "batchId"
 *                                          -> Item[]  (one item per image, status "queued")
 *   GET    /api/items?batchId=...          -> Item[]  (newest first; all items when batchId is omitted)
 *   GET    /api/items/:id                  -> Item
 *   PATCH  /api/items/:id                  (body: ItemPatch) -> Item  (valuation is recomputed)
 *   POST   /api/items/:id/retry            -> Item  (re-queued from the start)
 *   DELETE /api/items/:id                  -> 204
 *   GET    /api/events                     text/event-stream; each message: data: <ItemEvent as JSON>
 *   GET    /api/export.csv?batchId=...     text/csv
 *   GET    /media/<file>                   uploaded image and thumbnail files (Item.imageUrl / Item.thumbUrl)
 *
 * Errors: non-2xx with body ApiError.
 */

export type ProviderId = 'claude-cli' | 'codex-cli' | 'ollama' | 'anthropic-api' | 'openai-compatible' | 'mock';
export type SourceId = 'kleinanzeigen' | 'ebay' | 'manual';
export type Verdict = 'red' | 'yellow' | 'green' | 'unknown';
export type ItemStatus = 'queued' | 'identifying' | 'pricing' | 'done' | 'error';
export type Condition = 'new' | 'good' | 'used' | 'defective' | 'unknown';
export type SaleChance = 'low' | 'medium' | 'high';
export type Language = 'de' | 'en';

/** What the vision model says about the photo. */
export interface Identification {
  /** Short name a buyer would search for, in German (the marketplaces are German). */
  name: string;
  brand?: string;
  model?: string;
  category: string;
  condition: Condition;
  /** Visible condition details, one short sentence per language. */
  conditionNotes: { de: string; en: string };
  /** One-line description per language for the result card. */
  summary: { de: string; en: string };
  /** 1 to 3 marketplace search queries, most specific first, German. */
  searchQueries: string[];
  /** 0..1, how sure the model is about name/brand/model. */
  confidence: number;
}

export interface Comparable {
  source: SourceId;
  title: string;
  priceEur: number;
  shippingEur?: number;
  url: string;
  listedAt?: string;
  /** false when the listing was filtered out (accessory, defect, wanted ad, outlier). */
  relevant: boolean;
  excludedReason?: 'accessory' | 'defective' | 'wanted' | 'outlier-low' | 'different-item' | 'other';
}

export interface SourceResult {
  source: SourceId;
  status: 'ok' | 'empty' | 'blocked' | 'disabled' | 'not-configured' | 'error';
  query?: string;
  /** Total number of offers the marketplace reports for the query (may exceed comparables.length). */
  totalOffers?: number;
  comparables: Comparable[];
  fetchedAt: string;
  fromCache?: boolean;
  /** Link the user can open to check the search by hand. */
  searchUrl?: string;
  message?: string;
}

export interface Valuation {
  /** Number of relevant comparables the prices are based on. */
  comparableCount: number;
  /** Sum of totalOffers over all sources that answered. */
  offerCount: number;
  minPriceEur: number;
  maxPriceEur: number;
  medianPriceEur: number;
  /** Lowest comparable price minus Settings.undercutEur, never below 1. */
  realisticPriceEur: number;
  /** Threshold the verdict was computed against (Settings.thresholdEur, plus shipping when the seller pays it). */
  effectiveThresholdEur: number;
  /** red: below threshold*(1-band). yellow: within the band. green: above threshold*(1+band). */
  verdict: Verdict;
  saleChance: SaleChance;
  /** 0..1 heuristic from supply, price spread and identification confidence. Not based on sold data. */
  saleChanceScore: number;
}

export interface ManualEntry {
  source: 'kleinanzeigen' | 'ebay';
  minPriceEur: number;
  maxPriceEur?: number;
  offerCount: number;
}

export interface Item {
  id: string;
  batchId: string;
  createdAt: string;
  updatedAt: string;
  status: ItemStatus;
  originalName: string;
  imageUrl: string;
  thumbUrl: string;
  identification?: Identification;
  /** Which provider and model produced the identification. */
  identifiedBy?: { provider: ProviderId; model?: string };
  sources: SourceResult[];
  manual: ManualEntry[];
  valuation?: Valuation;
  error?: { code: string; message: string };
}

export interface ItemPatch {
  /** Correct the model: any field given replaces the stored one; searchQueries triggers a new price lookup. */
  identification?: Partial<Identification>;
  /** Replaces the list of manual entries. */
  manual?: ManualEntry[];
  /** Mark single comparables as relevant or not, by url. */
  comparableOverrides?: { url: string; relevant: boolean }[];
}

export type ItemEvent =
  | { type: 'item'; item: Item }
  | { type: 'deleted'; id: string }
  | { type: 'ping' };

export interface ProviderChoice {
  provider: ProviderId;
  /** Model name as the provider understands it; empty = provider default. */
  model?: string;
}

export interface Settings {
  language: Language;
  /** "Worth it from" price for the item itself, EUR. */
  thresholdEur: number;
  /** buyer: buyer pays shipping on top, threshold stays as is. seller: shippingEur is added to the threshold. */
  shippingPaidBy: 'buyer' | 'seller';
  shippingEur: number;
  /** Width of the yellow band around the threshold, percent (20 = plus/minus 20 %). */
  yellowBandPct: number;
  /** Amount to go below the cheapest comparable, EUR. */
  undercutEur: number;
  /** Drop comparables the model marks as not comparable and prices below outlierMedianFraction * median. */
  filterOutliers: boolean;
  outlierMedianFraction: number;
  ai: {
    identify: ProviderChoice;
    /** Listing texts (later milestone). */
    text: ProviderChoice;
    /** Relevance check of comparables; provider "mock" here means "skip the check". */
    relevance: ProviderChoice;
    ollamaUrl: string;
    openaiBaseUrl: string;
  };
  sources: {
    kleinanzeigen: { enabled: boolean; minDelayMs: number; cacheHours: number };
    ebay: { enabled: boolean; marketplace: string };
  };
}

export const DEFAULT_SETTINGS: Settings = {
  language: 'de',
  thresholdEur: 20,
  shippingPaidBy: 'buyer',
  shippingEur: 5,
  yellowBandPct: 20,
  undercutEur: 1,
  filterOutliers: true,
  outlierMedianFraction: 0.4,
  ai: {
    identify: { provider: 'claude-cli' },
    text: { provider: 'claude-cli' },
    relevance: { provider: 'claude-cli' },
    ollamaUrl: 'http://localhost:11434',
    openaiBaseUrl: 'https://api.openai.com/v1',
  },
  sources: {
    kleinanzeigen: { enabled: true, minDelayMs: 4000, cacheHours: 24 },
    ebay: { enabled: true, marketplace: 'EBAY_DE' },
  },
};

export interface ProviderInfo {
  id: ProviderId;
  /** Installed / reachable / key present. Secrets come from environment variables only, never from the UI. */
  available: boolean;
  supportsVision: boolean;
  /** Why it is not available, or which env var is missing. English, shown as is. */
  detail?: string;
  defaultModel?: string;
}

export interface SourceInfo {
  id: SourceId;
  enabled: boolean;
  configured: boolean;
  detail?: string;
}

export interface ApiError {
  error: { code: string; message: string };
}
