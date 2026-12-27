import type {
  CheckAnswer, Comparable, ConditionCheck, ManualEntry, SaleChance, Settings, SourceResult, Valuation, Verdict,
} from '@gc/shared';
import type { ExcludedReason } from './db.js';

export interface ValuationInput {
  sources: SourceResult[];
  manual: ManualEntry[];
  /** Comparables rejected by the AI relevance check, by url. */
  aiExcluded: Record<string, ExcludedReason>;
  /** User decisions by url; they win over the AI check and the outlier filter. */
  overrides: Record<string, boolean>;
  /** Identification.confidence; 0.5 is assumed when unknown. */
  confidence?: number;
  checks?: ConditionCheck[];
  /** The user's answers, by check id. */
  checkAnswers?: Record<string, CheckAnswer>;
  settings: Pick<
    Settings,
    | 'thresholdEur'
    | 'shippingPaidBy'
    | 'shippingEur'
    | 'yellowBandPct'
    | 'undercutEur'
    | 'filterOutliers'
    | 'outlierMedianFraction'
  >;
}

/**
 * Price of a broken item as a share of the working price, used only when no defective offers were found. Listings for
 * parts or repair usually ask for roughly 20 to 40 % of the working price; this is an assumption, not measured data.
 */
export const DEFECTIVE_PRICE_SHARE = 0.3;

const cents = (n: number) => Math.round(n * 100) / 100;
const clamp01 = (n: number) => Math.min(1, Math.max(0, n));

export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** red below threshold*(1-band), green above threshold*(1+band), yellow in between (limits included). */
export function verdictFor(price: number, threshold: number, bandPct: number): Verdict {
  if (price < cents(threshold * (1 - bandPct / 100))) return 'red';
  if (price > cents(threshold * (1 + bandPct / 100))) return 'green';
  return 'yellow';
}

/**
 * Sale chance, a heuristic. It does NOT use sold data, because no source provides any.
 *
 *   supply     = 1 - log10(1 + offers) / 4      few competing offers are good: 1 -> 0.92, 100 -> 0.50, 10000 -> 0
 *   discount   = (1 - realistic / median) / 0.5 how far our price is below the typical asking price; 50 % off -> 1
 *   confidence = how sure the identification is
 *   score      = 0.4 * supply + 0.3 * discount + 0.3 * confidence, each part limited to 0..1
 *
 * With fewer than 3 comparables the score is multiplied by 0.8, since the prices are weak evidence.
 * high: score >= 0.65, medium: score >= 0.4, low: below.
 */
export function saleChance(input: {
  offerCount: number;
  comparableCount: number;
  realistic: number;
  medianPrice: number;
  confidence: number;
}): { saleChance: SaleChance; saleChanceScore: number } {
  const supply = clamp01(1 - Math.log10(1 + input.offerCount) / 4);
  const discount = input.medianPrice > 0 ? clamp01((1 - input.realistic / input.medianPrice) / 0.5) : 0;
  let score = 0.4 * supply + 0.3 * discount + 0.3 * clamp01(input.confidence);
  if (input.comparableCount < 3) score *= 0.8;
  score = cents(score);
  return { saleChance: score >= 0.65 ? 'high' : score >= 0.4 ? 'medium' : 'low', saleChanceScore: score };
}

/** The user's answer counts first (also "unknown"), then what a photo shows. */
export function effectiveAnswer(check: ConditionCheck, answers: Record<string, CheckAnswer>): 'yes' | 'no' | undefined {
  const answer = answers[check.id] ?? check.seenInPhotos;
  return answer === 'unknown' ? undefined : answer;
}

/** Offers that the relevance check marked as defective, unless the user excluded them. */
function defectivePrices(input: ValuationInput): number[] {
  const prices = input.sources
    .flatMap((s) => s.comparables)
    .filter((c) => input.aiExcluded[c.url] === 'defective' && input.overrides[c.url] !== false)
    .map((c) => c.priceEur);
  const limit = input.settings.filterOutliers ? input.settings.outlierMedianFraction * median(prices) : 0;
  return prices.filter((p) => p >= limit);
}

function mark(c: Comparable, excludedReason?: ExcludedReason): Comparable {
  const { excludedReason: _old, ...rest } = c;
  return excludedReason ? { ...rest, relevant: false, excludedReason } : { ...rest, relevant: true };
}

/**
 * Pure: decides which comparables count and derives the prices from them. Flags are rebuilt from the inputs
 * on every call, so it can be repeated after a settings change or a user override.
 *
 * Manual entries contribute their minimum and maximum as prices and are never treated as outliers.
 * For a marketplace with a manual entry, the entered offer count replaces the one from the search.
 *
 * Condition checks: if one with ifNo "defective" is answered "no", the offers marked as defective are the price base
 * (min, max and median then describe them; manual prices are taken as prices of working items and do not count).
 * Without such offers the base is DEFECTIVE_PRICE_SHARE of the working price, and min, max and median stay those of
 * working offers. `relevant` always refers to a working item. Then each "discount" check answered "no" lowers the
 * price by its percentage, one after the other. The verdict uses the final price.
 */
export function evaluate(input: ValuationInput): { sources: SourceResult[]; valuation: Valuation } {
  const { settings, overrides } = input;

  let sources = input.sources.map((s) => ({
    ...s,
    comparables: s.comparables.map((c) => {
      const override = overrides[c.url];
      if (override !== undefined) return mark(c, override ? undefined : (input.aiExcluded[c.url] ?? 'other'));
      return mark(c, settings.filterOutliers ? input.aiExcluded[c.url] : undefined);
    }),
  }));

  const manualPrices = input.manual.flatMap((m) =>
    m.maxPriceEur !== undefined && m.maxPriceEur > m.minPriceEur ? [m.minPriceEur, m.maxPriceEur] : [m.minPriceEur],
  );
  const relevantPrices = () => [
    ...sources.flatMap((s) => s.comparables.filter((c) => c.relevant).map((c) => c.priceEur)),
    ...manualPrices,
  ];

  if (settings.filterOutliers) {
    const limit = settings.outlierMedianFraction * median(relevantPrices());
    sources = sources.map((s) => ({
      ...s,
      comparables: s.comparables.map((c) =>
        c.relevant && overrides[c.url] === undefined && c.priceEur < limit ? mark(c, 'outlier-low') : c,
      ),
    }));
  }

  const manualMarkets = new Set<string>(input.manual.map((m) => m.source));
  const offerCount =
    sources.reduce((sum, s) => sum + (manualMarkets.has(s.source) ? 0 : (s.totalOffers ?? 0)), 0) +
    input.manual.reduce((sum, m) => sum + m.offerCount, 0);
  const effectiveThresholdEur = cents(
    settings.thresholdEur + (settings.shippingPaidBy === 'seller' ? settings.shippingEur : 0),
  );

  const checks = input.checks ?? [];
  const answers = input.checkAnswers ?? {};
  const isDefective = checks.some((c) => c.ifNo === 'defective' && effectiveAnswer(c, answers) === 'no');
  const untestedCheckIds = checks
    .filter((c) => c.ifNo === 'defective' && effectiveAnswer(c, answers) === undefined)
    .map((c) => c.id);
  const adjustments = checks
    .filter((c) => c.ifNo === 'discount' && c.discountPct && effectiveAnswer(c, answers) === 'no')
    .map((c) => ({ checkId: c.id, pct: c.discountPct! }));

  const forParts = isDefective ? defectivePrices(input) : [];
  const basisEstimated = isDefective && forParts.length === 0;
  const prices = forParts.length > 0 ? forParts : relevantPrices();
  if (prices.length === 0) {
    return {
      sources,
      valuation: {
        comparableCount: 0,
        offerCount,
        minPriceEur: 0,
        maxPriceEur: 0,
        medianPriceEur: 0,
        realisticPriceEur: 0,
        effectiveThresholdEur,
        verdict: 'unknown',
        saleChance: 'low',
        saleChanceScore: 0,
        basis: isDefective ? 'defective' : 'working',
        basePriceEur: 0,
        adjustments: [],
        untestedCheckIds,
      },
    };
  }

  const minPriceEur = cents(Math.min(...prices));
  const medianPriceEur = cents(median(prices));
  const undercut = Math.max(1, minPriceEur - settings.undercutEur);
  const basePriceEur = Math.max(1, cents(basisEstimated ? undercut * DEFECTIVE_PRICE_SHARE : undercut));
  const realisticPriceEur = Math.max(1, cents(adjustments.reduce((p, a) => p * (1 - a.pct / 100), basePriceEur)));
  return {
    sources,
    valuation: {
      comparableCount: prices.length,
      offerCount,
      minPriceEur,
      maxPriceEur: cents(Math.max(...prices)),
      medianPriceEur,
      realisticPriceEur,
      effectiveThresholdEur,
      verdict: verdictFor(realisticPriceEur, effectiveThresholdEur, settings.yellowBandPct),
      ...saleChance({
        offerCount,
        comparableCount: prices.length,
        // A discount for a missing part is no bargain, so the advantage is measured before it. An estimated
        // price for a broken item has no median to compare with.
        realistic: basisEstimated ? medianPriceEur : basePriceEur,
        medianPrice: medianPriceEur,
        confidence: input.confidence ?? 0.5,
      }),
      basis: isDefective ? 'defective' : 'working',
      ...(basisEstimated && { basisEstimated }),
      basePriceEur,
      adjustments,
      untestedCheckIds,
    },
  };
}
