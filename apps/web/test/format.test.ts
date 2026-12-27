import { describe, expect, it } from 'vitest';
import { formatPercent, formatPrice, priceOf, selectItems, summarize, verdictOf } from '../src/format';
import { sampleItems } from '../src/mock/samples';
import { mergeFetched, upsert } from '../src/items/store';

const items = sampleItems();
const byId = (id: string) => items.find((i) => i.id === id)!;
const plain = (s: string) => s.replace(/\s/g, ' ');

describe('price formatting', () => {
  it('uses the locale and hides empty decimals', () => {
    expect(plain(formatPrice(65, 'de-DE'))).toBe('65 €');
    expect(plain(formatPrice(1234.5, 'de-DE'))).toBe('1.234,50 €');
    expect(formatPrice(65, 'en-GB')).toBe('€65');
    expect(plain(formatPercent(0.92, 'de-DE'))).toBe('92 %');
  });
});

describe('verdicts', () => {
  it('has no verdict or price until the item is done', () => {
    expect(verdictOf(byId('green'))).toBe('green');
    expect(verdictOf({ ...byId('green'), status: 'pricing' })).toBe('unknown');
    expect(priceOf({ ...byId('green'), status: 'queued' })).toBeUndefined();
    expect(priceOf(byId('unknown'))).toBeUndefined();
  });

  it('counts per verdict and sums only green prices', () => {
    const { counts, greenSum } = summarize(items);
    expect(counts).toEqual({ green: 2, yellow: 2, red: 2, unknown: 7 });
    expect(greenSum).toBe(112);
  });

  it('filters and sorts, items without price last', () => {
    expect(selectItems(items, 'red', undefined, 'newest').map((i) => i.id)).toEqual(['controller', 'red']);
    expect(selectItems(items, 'all', 20, 'price-asc').map((i) => i.id)).toEqual(['yellow', 'cutlery', 'ipod', 'green']);
    expect(selectItems(items, 'all', undefined, 'price-desc').slice(0, 3).map((i) => i.id)).toEqual(['green', 'ipod', 'cutlery']);
    expect(selectItems(items, 'all', undefined, 'newest')[0]!.id).toBe('waiting');
  });
});

describe('live list merging', () => {
  const old = byId('green');
  const newer = { ...old, updatedAt: '2030-01-01T00:00:00Z', originalName: 'newer' };

  it('never goes back to an older version', () => {
    expect(upsert([newer], old)).toEqual([newer]);
    expect(upsert([old], newer)).toEqual([newer]);
  });

  it('keeps events that arrived while a refetch was running', () => {
    const merged = mergeFetched([newer, byId('red')], [old, byId('yellow')], new Set([old.id]), new Set(['yellow']));
    expect(merged).toEqual([newer]);
  });
});
