import type { Item, Verdict } from '@gc/shared';

export function formatPrice(value: number, locale: string): string {
  const whole = Number.isInteger(value);
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: 'EUR',
    minimumFractionDigits: whole ? 0 : 2,
    maximumFractionDigits: whole ? 0 : 2,
  }).format(value);
}

export const formatNumber = (value: number, locale: string) => new Intl.NumberFormat(locale).format(value);

export const formatPercent = (ratio: number, locale: string) =>
  new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 0 }).format(ratio);

/** An item only has a verdict once it is done and has a valuation. */
export function verdictOf(item: Item): Verdict {
  return item.status === 'done' && item.valuation ? item.valuation.verdict : 'unknown';
}

/** Realistic price, or undefined when nothing was comparable. */
export function priceOf(item: Item): number | undefined {
  const v = item.valuation;
  return item.status === 'done' && v && v.comparableCount > 0 ? v.realisticPriceEur : undefined;
}

export const isBusy = (item: Item) => item.status === 'queued' || item.status === 'identifying' || item.status === 'pricing';

export type SortKey = 'newest' | 'price-desc' | 'price-asc';

export function selectItems(items: Item[], filter: Verdict | 'all', minPrice: number | undefined, sort: SortKey): Item[] {
  const list = items.filter((item) => {
    if (filter !== 'all' && verdictOf(item) !== filter) return false;
    if (minPrice !== undefined && (priceOf(item) ?? -1) < minPrice) return false;
    return true;
  });
  const newest = (a: Item, b: Item) => b.createdAt.localeCompare(a.createdAt);
  if (sort === 'newest') return list.sort(newest);
  const direction = sort === 'price-asc' ? 1 : -1;
  return list.sort((a, b) => {
    const pa = priceOf(a);
    const pb = priceOf(b);
    // Items without a price always go last.
    if (pa === undefined || pb === undefined) return (pa === undefined ? 1 : 0) - (pb === undefined ? 1 : 0) || newest(a, b);
    return (pa - pb) * direction || newest(a, b);
  });
}

export function summarize(items: Item[]) {
  const counts: Record<Verdict, number> = { green: 0, yellow: 0, red: 0, unknown: 0 };
  let greenSum = 0;
  for (const item of items) {
    const verdict = verdictOf(item);
    counts[verdict] += 1;
    if (verdict === 'green') greenSum += priceOf(item) ?? 0;
  }
  return { counts, greenSum };
}
