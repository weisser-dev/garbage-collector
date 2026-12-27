import type { Item } from '@gc/shared';

/** Insert or replace, never going back to an older version. */
export function upsert(items: Item[], item: Item): Item[] {
  const index = items.findIndex((i) => i.id === item.id);
  if (index < 0) return [item, ...items];
  if (items[index]!.updatedAt > item.updatedAt) return items;
  const next = items.slice();
  next[index] = item;
  return next;
}

/**
 * Apply a fetched list. Events that arrived while the request was running
 * (`touched`, `deleted`) win over the possibly older list.
 */
export function mergeFetched(current: Item[], fetched: Item[], touched: Set<string>, deleted: Set<string>): Item[] {
  let next = fetched.filter((i) => !deleted.has(i.id));
  for (const item of current) if (touched.has(item.id)) next = upsert(next, item);
  return next;
}
