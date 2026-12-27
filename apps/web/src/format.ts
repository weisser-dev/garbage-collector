import { CATEGORIES, type CategoryId, type Item, type Language, type Verdict } from '@gc/shared';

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

export const isBusy = (item: Item) => item.status !== 'done' && item.status !== 'error' && item.status !== 'waiting';

/** 'category' groups by the fixed categories, most expensive first inside each. */
export type SortKey = 'newest' | 'price-desc' | 'price-asc' | 'category';

/** 'none': no category, because the item is older than the categories or not identified. */
export type CategoryKey = CategoryId | 'none';

export const categoryOf = (item: Item): CategoryKey => item.identification?.categoryId ?? 'none';

export const categoryLabel = (id: CategoryId, language: Language) => CATEGORIES.find((c) => c.id === id)?.[language] ?? id;

/** "Bücher · Roman": the fixed category and the free-text kind, without saying the same twice. */
export function kindLine(item: Item, language: Language): string {
  const id = item.identification;
  if (!id) return '';
  const fixed = id.categoryId ? categoryLabel(id.categoryId, language) : '';
  const free = id.category?.trim() ?? '';
  return [fixed, free.toLowerCase() === fixed.toLowerCase() ? '' : free].filter(Boolean).join(' · ');
}

export interface CategoryGroup {
  key: CategoryKey;
  items: Item[];
  /** Realistic prices of the green and yellow items together. */
  sum: number;
}

/** The categories that occur, in display order, "none" last. The order inside a group stays. */
export function groupByCategory(items: Item[]): CategoryGroup[] {
  const groups = new Map<CategoryKey, Item[]>();
  for (const item of items) {
    const key = categoryOf(item);
    const members = groups.get(key);
    if (members) members.push(item);
    else groups.set(key, [item]);
  }
  const order: CategoryKey[] = [...CATEGORIES.map((c) => c.id), 'none'];
  // An id this version does not know still has to show up.
  for (const key of groups.keys()) if (!order.includes(key)) order.push(key);
  return order.flatMap((key) => {
    const members = groups.get(key);
    if (!members) return [];
    const sum = members.reduce((total, item) => total + (['green', 'yellow'].includes(verdictOf(item)) ? (priceOf(item) ?? 0) : 0), 0);
    return [{ key, items: members, sum }];
  });
}

export function selectItems(items: Item[], filter: Verdict | 'all', minPrice: number | undefined, sort: SortKey): Item[] {
  const list = items.filter((item) => {
    if (filter !== 'all' && verdictOf(item) !== filter) return false;
    if (minPrice !== undefined && (priceOf(item) ?? -1) < minPrice) return false;
    return true;
  });
  const newest = (a: Item, b: Item) => b.createdAt.localeCompare(a.createdAt);
  if (sort === 'newest') return list.sort(newest);
  // Grouping by category keeps this order inside each group.
  const direction = sort === 'price-asc' ? 1 : -1;
  return list.sort((a, b) => {
    const pa = priceOf(a);
    const pb = priceOf(b);
    // Items without a price always go last.
    if (pa === undefined || pb === undefined) return (pa === undefined ? 1 : 0) - (pb === undefined ? 1 : 0) || newest(a, b);
    return (pa - pb) * direction || newest(a, b);
  });
}

export const needsCloseup = (item: Item) => item.status === 'error' && item.error?.code === 'needs_closeup';

export const isSet = (item: Item) => item.identification?.kind === 'set';

/** Number of pieces of a set, when known. */
export function piecesOf(item: Item): number | undefined {
  const n = item.identification?.pieces ?? item.focus?.pieces;
  return n !== undefined && n > 1 ? n : undefined;
}

/** Items cut out of the same overview photo. */
export interface PhotoGroup {
  groupId: string;
  items: Item[];
}

/**
 * Pull the items of one overview photo together, at the place of the first of them; the order inside stays.
 * A lone member (the others filtered out or deleted) is listed like any other item.
 */
export function groupByPhoto(items: Item[]): (Item | PhotoGroup)[] {
  const groups = new Map<string, Item[]>();
  for (const item of items) {
    const key = item.focus?.groupId;
    if (key === undefined) continue;
    const members = groups.get(key);
    if (members) members.push(item);
    else groups.set(key, [item]);
  }
  return items.flatMap((item): (Item | PhotoGroup)[] => {
    const groupId = item.focus?.groupId;
    const members = groupId === undefined ? undefined : groups.get(groupId)!;
    if (!members || members.length < 2) return [item];
    return members[0] === item ? [{ groupId: groupId!, items: members }] : [];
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
