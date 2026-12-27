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
 *   POST   /api/items                      multipart/form-data, field "images" repeated, optional fields "batchId" and
 *                                          "hold". Without hold: one item per image, status "queued" (processed at once).
 *                                          With hold=1: one item per image, status "waiting", nothing is processed until
 *                                          POST /api/batches/:batchId/process. Fields must come before the files.
 *                                          -> Item[]
 *   POST   /api/batches/:batchId/process   (body: ProcessBatchRequest) -> Item[]  (the items of the batch afterwards).
 *                                          "separate": every waiting item is queued as it is. "together": all waiting
 *                                          items become one item with all photos. "auto": the waiting items get status
 *                                          "grouping", a model sorts the photos into objects, items are merged
 *                                          accordingly (merged-away items are announced as "deleted" events) and queued.
 *                                          If grouping fails the items are queued separately and Item.groupingNote says so.
 *                                          With findObjects (default true for "auto" and "separate", ignored for
 *                                          "together"): every item that ends up with exactly ONE photo is first checked
 *                                          for several separately sellable objects (a shelf of books, a board of cups).
 *                                          If the photo shows more than one, the item is replaced by one item per object
 *                                          (see Item.focus); the replaced item is announced as a "deleted" event.
 *   POST   /api/items/:id/objects          -> Item[]  (same check for one existing single-photo item, on request:
 *                                          "this photo shows several things". Returns the items that replace it, or
 *                                          the unchanged item in a list when only one object was found. Synchronous,
 *                                          may take up to two minutes. 409 for items with several photos.)
 *   POST   /api/items/merge                (body: MergeRequest) -> Item  (first id survives and gets all photos in the
 *                                          given order; the others are deleted; the item is re-queued from the start)
 *   POST   /api/items/:id/split            (body: SplitRequest) -> Item[]  (the named photos move to ONE new item in the
 *                                          same batch; both items are re-queued; at least one photo must stay)
 *   POST   /api/items/:id/listing          (body: ListingRequest) -> Item  (writes Item.listing with the text model;
 *                                          synchronous, may take up to a minute)
 *   POST   /api/items/:id/photos/:photoId/enhance  (body: EnhanceRequest) -> Item  (sets Photo.enhancedUrl)
 *   POST   /api/items/:id/sales-image      -> Item  (an image model draws ONE clean sales picture of the object from
 *                                          its photos and appends it to Item.salesImages; synchronous, up to five
 *                                          minutes; 409 "image_model_unavailable" when no provider can do it)
 *   DELETE /api/items/:id/sales-image/:imageId  -> Item
 *   POST   /api/categories/assign          -> { assigned: number }  (gives every identified item without
 *                                          Identification.categoryId one, with the text model, many items per call;
 *                                          for items stored by older versions; announces changed items as events)
 *   GET    /api/items?batchId=...          -> Item[]  (newest first; all items when batchId is omitted)
 *   GET    /api/items/:id                  -> Item
 *   PATCH  /api/items/:id                  (body: ItemPatch) -> Item  (valuation is recomputed)
 *   POST   /api/items/:id/retry            -> Item  (re-queued from the start)
 *   DELETE /api/items/:id                  -> 204
 *   GET    /api/events                     text/event-stream; each message: data: <ItemEvent as JSON>
 *   GET    /api/export.csv?batchId=...     text/csv
 *   GET    /media/<file>                   image files (Photo.imageUrl / thumbUrl / enhancedUrl); add ?download=1 for an
 *                                          attachment response with a readable file name
 *
 * Errors: non-2xx with body ApiError.
 */

export type ProviderId = 'claude-cli' | 'codex-cli' | 'ollama' | 'anthropic-api' | 'openai-compatible' | 'mock';
export type SourceId = 'kleinanzeigen' | 'ebay' | 'manual';
export type Verdict = 'red' | 'yellow' | 'green' | 'unknown';
/**
 * waiting: uploaded with hold, not processed yet. grouping: a model is sorting the photos of the batch into objects,
 * or looking for several objects in the photo of this item.
 */
export type ItemStatus = 'waiting' | 'grouping' | 'queued' | 'identifying' | 'pricing' | 'done' | 'error';
export type CheckAnswer = 'yes' | 'no' | 'unknown';
export type Condition = 'new' | 'good' | 'used' | 'defective' | 'unknown';
export type SaleChance = 'low' | 'medium' | 'high';
export type Language = 'de' | 'en';

/**
 * Fixed categories, so that lists can be filtered and grouped. The model must pick exactly one; "other" only when
 * nothing fits. Order = display order.
 */
export const CATEGORIES = [
  { id: 'books', de: 'Bücher', en: 'Books' },
  { id: 'media', de: 'Filme, Musik & Spiele', en: 'Films, music & games' },
  { id: 'electronics', de: 'Elektronik', en: 'Electronics' },
  { id: 'photo-optics', de: 'Foto & Optik', en: 'Photo & optics' },
  { id: 'appliances', de: 'Haushaltsgeräte', en: 'Household appliances' },
  { id: 'kitchenware', de: 'Küche & Haushalt', en: 'Kitchen & household' },
  { id: 'porcelain-ceramics', de: 'Porzellan & Keramik', en: 'Porcelain & ceramics' },
  { id: 'glass-crystal', de: 'Glas & Kristall', en: 'Glass & crystal' },
  { id: 'cutlery-silver', de: 'Besteck & Silber', en: 'Cutlery & silver' },
  { id: 'metalware', de: 'Zinn, Messing & Kupfer', en: 'Pewter, brass & copper' },
  { id: 'clocks-watches', de: 'Uhren', en: 'Clocks & watches' },
  { id: 'jewelry', de: 'Schmuck', en: 'Jewellery' },
  { id: 'art-pictures', de: 'Bilder & Kunst', en: 'Pictures & art' },
  { id: 'decoration', de: 'Dekoration', en: 'Decoration' },
  { id: 'furniture', de: 'Möbel', en: 'Furniture' },
  { id: 'lamps', de: 'Lampen', en: 'Lamps' },
  { id: 'textiles-clothing', de: 'Textilien & Kleidung', en: 'Textiles & clothing' },
  { id: 'toys', de: 'Spielzeug', en: 'Toys' },
  { id: 'musical-instruments', de: 'Musikinstrumente', en: 'Musical instruments' },
  { id: 'tools-garden', de: 'Werkzeug & Garten', en: 'Tools & garden' },
  { id: 'sports-leisure', de: 'Sport & Freizeit', en: 'Sports & leisure' },
  { id: 'collectibles', de: 'Sammeln (Münzen, Marken, Karten)', en: 'Collectibles (coins, stamps, cards)' },
  { id: 'other', de: 'Sonstiges', en: 'Other' },
] as const;
export type CategoryId = (typeof CATEGORIES)[number]['id'];

/** What the vision model says about the photo. */
export interface Identification {
  /** Short name a buyer would search for, in German (the marketplaces are German). */
  name: string;
  brand?: string;
  model?: string;
  /** Free-text kind of thing, German ("Zinnbecher", "Roman"). For display next to the fixed category. */
  category: string;
  /** One of CATEGORIES. Always set by this version; missing only in items stored by older versions. */
  categoryId?: CategoryId;
  condition: Condition;
  /** Visible condition details, one short sentence per language. */
  conditionNotes: { de: string; en: string };
  /** One-line description per language for the result card. */
  summary: { de: string; en: string };
  /** 1 to 3 marketplace search queries, most specific first, German. */
  searchQueries: string[];
  /** 0..1, how sure the model is about name/brand/model. */
  confidence: number;
  /**
   * 0 to 4 yes/no questions whose answer moves the price of THIS kind of object (electronics: "Does it power on?",
   * "Charging cable included?"; a cutlery set: "Complete?"). Empty when nothing of the kind matters.
   */
  checks: ConditionCheck[];
  /**
   * single: one thing. set: several pieces that are normally offered together as one lot (6 matching cups, a coffee
   * service, volumes 1-6 of a series, a cutlery service). Missing in items stored by older versions = single.
   */
  kind?: 'single' | 'set';
  /** Number of pieces of a set as far as the photos show; 1 for single. */
  pieces?: number;
  /**
   * Only for sets whose pieces could also be sold one by one: 1 or 2 search queries for ONE piece (German, most
   * specific first). Empty when splitting makes no sense (a pair of shoes, a board game, pot with its lid).
   */
  pieceSearchQueries?: string[];
}

export interface ConditionCheck {
  /** Stable slug, unique within the item, e.g. "powers-on". */
  id: string;
  question: { de: string; en: string };
  /** What the answer "no" means: defective = compare with defective offers; discount = price reduced by discountPct. */
  ifNo: 'defective' | 'discount';
  /** Model estimate, 1..90, only for ifNo "discount". */
  discountPct?: number;
  /** What the photos show, if they show it (cable lying next to the device). The user's answer wins. */
  seenInPhotos?: 'yes' | 'no';
}

export interface Photo {
  id: string;
  originalName: string;
  imageUrl: string;
  thumbUrl: string;
  /** Cleaned-up copy for a listing, when one was made. */
  enhancedUrl?: string;
  enhancedBy?: 'basic' | 'codex';
}

/**
 * Set on an item that is ONE of several objects found in a shared overview photo. Such an item has two photos: first
 * a cut-out of the object (the cover), then the whole overview photo. The model appraises only this object.
 */
export interface ObjectFocus {
  /** What the finder model called it, German, e.g. "Buch: Ganghofer, Die Martinsklause". Given to the appraiser. */
  label: string;
  /** Where it is in the overview photo, one short phrase per language ("4th spine from the left, middle shelf"). */
  position: { de: string; en: string };
  /** Region in the overview photo, fractions 0..1 of width and height, before padding. */
  box?: { x: number; y: number; w: number; h: number };
  /** Number of pieces when the object is a lot sold together (6 matching cups, 6 volumes). 1 otherwise. */
  pieces: number;
  /** File name of the overview photo, to show "from photo ...". */
  fromPhoto: string;
  /** Shared by all items that came out of the same overview photo. */
  groupId: string;
  /** Number of objects found in that photo (at the time it was split). */
  ofTotal: number;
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
  /**
   * working: prices of comparable working offers. defective: a check with ifNo "defective" is answered "no", so the
   * prices come from offers marked defective (or, without such offers, from the working price with a flat discount;
   * then basisEstimated is true).
   */
  basis: 'working' | 'defective';
  basisEstimated?: boolean;
  /** realisticPriceEur before the discounts in adjustments. Equal to realisticPriceEur when there are none. */
  basePriceEur: number;
  /** Discounts applied because of answered checks, in order. */
  adjustments: { checkId: string; pct: number }[];
  /** Ids of checks with ifNo "defective" that nobody answered: the price assumes a working item. */
  untestedCheckIds: string[];
  /** Present for a set with pieceSearchQueries once single-piece offers were looked up. */
  setComparison?: SetComparison;
}

/** Is the set worth more as one lot or sold piece by piece? Asking prices only, like everything else. */
export interface SetComparison {
  pieces: number;
  /** Realistic price of the whole set (= Valuation.realisticPriceEur at the time). */
  setPriceEur: number;
  /** Realistic price of ONE piece (lowest relevant single-piece offer minus undercut), when offers were found. */
  piecePriceEur?: number;
  /** piecePriceEur * pieces. */
  piecesTotalEur?: number;
  /** Relevant single-piece offers the piece price rests on. */
  pieceComparableCount: number;
  /**
   * set: the lot brings clearly more. pieces: piece by piece brings clearly more (at least 15 % and 3 EUR).
   * similar: in between. unknown: no usable single-piece offers or no set price.
   */
  better: 'set' | 'pieces' | 'similar' | 'unknown';
  /** true when one piece alone would be below the red limit of the threshold: many small listings that do not pay. */
  pieceBelowThreshold?: boolean;
}

/** A picture drawn by an image model for the listing. It is NOT a photo: details and flaws may differ from the object. */
export interface SalesImage {
  id: string;
  imageUrl: string;
  thumbUrl: string;
  generatedBy: { provider: ProviderId; model?: string };
  createdAt: string;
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
  /** Name of the first photo. */
  originalName: string;
  /** Cover = first photo. Kept next to photos for convenience. */
  imageUrl: string;
  thumbUrl: string;
  /** All photos of this object, at least one. The model sees all of them in one call. */
  photos: Photo[];
  /** Set when automatic grouping failed or was unsure; English, shown as is. */
  groupingNote?: string;
  /** Present when this item is one of several objects in a shared overview photo. Survives retry. */
  focus?: ObjectFocus;
  identification?: Identification;
  /**
   * Which provider and model produced the identification. escalatedFrom is set when a first, cheaper model was not
   * confident enough and the second one was asked (Settings.ai.escalation).
   */
  identifiedBy?: {
    provider: ProviderId;
    model?: string;
    escalatedFrom?: { provider: ProviderId; model?: string; confidence: number };
  };
  /** The user's answers to identification.checks, by check id. Missing = not answered. */
  checkAnswers: Record<string, CheckAnswer>;
  listing?: Listing;
  /** Generated sales pictures, oldest first. */
  salesImages?: SalesImage[];
  sources: SourceResult[];
  /** Lookups for ONE piece of a set (Identification.pieceSearchQueries). Same shape and rules as sources. */
  pieceSources?: SourceResult[];
  manual: ManualEntry[];
  valuation?: Valuation;
  /**
   * code "needs_closeup": the finder saw an object here but could not read or recognise it (dark, blurred, spine not
   * legible). No price lookup was made; the user should photograph it alone, or delete the item.
   */
  error?: { code: string; message: string };
}

/** Text for the user's own marketplace listing. German, because the marketplaces are. */
export interface Listing {
  title: string;
  description: string;
  priceEur: number;
  /** true once the user changed title, description or price by hand. */
  edited: boolean;
  generatedBy: { provider: ProviderId; model?: string };
  createdAt: string;
}

export interface ProcessBatchRequest {
  grouping: 'auto' | 'separate' | 'together';
  /** Look for several objects in single photos. Default true; ignored for "together". */
  findObjects?: boolean;
}
export interface MergeRequest {
  ids: string[];
}
export interface SplitRequest {
  photoIds: string[];
}
export interface ListingRequest {
  /** false or omitted: return the stored listing if there is one. true: write a new one. */
  regenerate?: boolean;
}
export interface EnhanceRequest {
  /** basic: rotate, exposure, mild sharpening, no content change. codex: image model clean-up, only if available. */
  method: 'basic' | 'codex';
}

export interface ItemPatch {
  /** Correct the model: any field given replaces the stored one; searchQueries triggers a new price lookup. */
  identification?: Partial<Identification>;
  /** Replaces the list of manual entries. */
  manual?: ManualEntry[];
  /** Mark single comparables as relevant or not, by url. */
  comparableOverrides?: { url: string; relevant: boolean }[];
  /** Answers to checks, merged into Item.checkAnswers; valuation is recomputed, no new lookup. */
  checkAnswers?: Record<string, CheckAnswer>;
  /** Hand edits of the listing (sets Listing.edited). Only when a listing exists. */
  listing?: Partial<Pick<Listing, 'title' | 'description' | 'priceEur'>>;
  /** New order of the photos (all ids of the item); the first becomes the cover. */
  photoOrder?: string[];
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
    /** First model that looks at the photos. */
    identify: ProviderChoice;
    /**
     * Second opinion: when the first model reports a confidence below belowConfidence (0..1), the photos go to this
     * model and its answer is used. The confidence is the model's own estimate, so this saves quota but does not catch
     * every mistake.
     */
    escalation: { enabled: boolean; belowConfidence: number; to: ProviderChoice };
    /** Sorts the photos of a batch into objects (ProcessBatchRequest "auto"). */
    grouping: ProviderChoice;
    /** Finds the separate objects in one overview photo. Needs to read small text, so not the cheapest model. */
    objects: ProviderChoice;
    /** Upper limit of objects taken from one photo, 2..60. Each object costs one identification and one lookup. */
    maxObjectsPerPhoto: number;
    /** Listing texts. */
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
    identify: { provider: 'claude-cli', model: 'haiku' },
    escalation: { enabled: true, belowConfidence: 0.8, to: { provider: 'claude-cli', model: 'sonnet' } },
    grouping: { provider: 'claude-cli', model: 'sonnet' },
    objects: { provider: 'claude-cli', model: 'sonnet' },
    maxObjectsPerPhoto: 30,
    text: { provider: 'claude-cli', model: 'sonnet' },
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
  /** Can clean up photos (EnhanceRequest "codex"). */
  supportsImageEdit?: boolean;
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
