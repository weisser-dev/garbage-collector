import { DEFAULT_SETTINGS } from '@gc/shared';
import { describe, expect, it } from 'vitest';
import { evaluate, median, saleChance, verdictFor, type ValuationInput } from '../src/valuation.js';
import { sourceResult } from './helpers.js';

const run = (input: Partial<ValuationInput>) =>
  evaluate({ sources: [], manual: [], aiExcluded: {}, overrides: {}, settings: DEFAULT_SETTINGS, ...input });

describe('median', () => {
  it('handles empty, odd and even lists without changing the input', () => {
    const values = [9, 1, 5];
    expect([median([]), median(values), median([1, 2, 3, 10])]).toEqual([0, 5, 2.5]);
    expect(values).toEqual([9, 1, 5]);
  });
});

describe('verdictFor', () => {
  it('counts both limits of the band as yellow', () => {
    expect([15.99, 16, 24, 24.01].map((p) => verdictFor(p, 20, 20))).toEqual(['red', 'yellow', 'yellow', 'green']);
  });
  it('is not thrown off by floating point limits', () => {
    expect(verdictFor(38.5, 35, 10)).toBe('yellow'); // 35 * 1.1 = 38.50000000000001
    expect(verdictFor(33, 30, 10)).toBe('yellow');
  });
});

describe('evaluate', () => {
  it('derives prices from the relevant comparables', () => {
    const { valuation } = run({ sources: [sourceResult([40, 30, 50], { totalOffers: 120 })], confidence: 0.9 });
    expect(valuation).toMatchObject({
      comparableCount: 3, offerCount: 120, minPriceEur: 30, maxPriceEur: 50, medianPriceEur: 40,
      realisticPriceEur: 29, effectiveThresholdEur: 20, verdict: 'green',
    });
  });

  it('is unknown without comparables', () => {
    const { valuation } = run({ sources: [sourceResult([], { status: 'empty' })] });
    expect(valuation).toMatchObject({ verdict: 'unknown', comparableCount: 0, realisticPriceEur: 0, saleChanceScore: 0 });
  });

  it('never goes below 1 EUR', () => {
    expect(run({ sources: [sourceResult([1.5])] }).valuation.realisticPriceEur).toBe(1);
  });

  it('adds shipping to the threshold only when the seller pays', () => {
    const sources = [sourceResult([26, 27, 28])];
    expect(run({ sources }).valuation.verdict).toBe('green');
    const seller = run({ sources, settings: { ...DEFAULT_SETTINGS, shippingPaidBy: 'seller' } }).valuation;
    expect(seller).toMatchObject({ effectiveThresholdEur: 25, verdict: 'yellow' });
  });

  it('drops low outliers against the median, but keeps them when the filter is off', () => {
    const sources = [sourceResult([5, 40, 50, 60])];
    const on = run({ sources });
    expect(on.sources[0]!.comparables[0]).toMatchObject({ relevant: false, excludedReason: 'outlier-low' });
    expect(on.valuation).toMatchObject({ minPriceEur: 40, comparableCount: 3 });
    expect(run({ sources, settings: { ...DEFAULT_SETTINGS, filterOutliers: false } }).valuation.minPriceEur).toBe(5);
  });

  it('applies the AI check before the median, and lets the user overrule both filters', () => {
    const sources = [sourceResult([5, 8, 40, 50, 60])];
    const aiExcluded = { 'https://example.test/8': 'accessory' } as const;
    expect(run({ sources, aiExcluded }).sources[0]!.comparables.map((c) => c.excludedReason)).toEqual([
      'outlier-low', 'accessory', undefined, undefined, undefined,
    ]);
    const overruled = run({
      sources, aiExcluded, overrides: { 'https://example.test/5': true, 'https://example.test/8': true, 'https://example.test/60': false },
    });
    expect(overruled.valuation).toMatchObject({ minPriceEur: 5, maxPriceEur: 50, comparableCount: 4 });
  });

  it('gives the same result when it runs on its own output', () => {
    const first = run({ sources: [sourceResult([5, 40, 50, 60])] });
    expect(run({ sources: first.sources })).toEqual(first);
  });

  it('folds in manual entries, which replace the offer count of that marketplace', () => {
    const { valuation } = run({
      sources: [sourceResult([], { status: 'blocked', totalOffers: 7 }), sourceResult([50], { source: 'ebay', totalOffers: 3 })],
      manual: [{ source: 'kleinanzeigen', minPriceEur: 10, maxPriceEur: 90, offerCount: 12 }],
    });
    expect(valuation).toMatchObject({ minPriceEur: 10, maxPriceEur: 90, comparableCount: 3, offerCount: 15 });
  });
});

describe('saleChance', () => {
  const base = { offerCount: 10, comparableCount: 10, realistic: 25, medianPrice: 50, confidence: 1 };
  it('falls with supply, and with too few comparables', () => {
    const good = saleChance(base);
    expect(good.saleChance).toBe('high');
    expect(saleChance({ ...base, offerCount: 5000 }).saleChanceScore).toBeLessThan(good.saleChanceScore);
    expect(saleChance({ ...base, comparableCount: 2 }).saleChanceScore).toBeLessThan(good.saleChanceScore);
    expect(saleChance({ ...base, offerCount: 5000, realistic: 50, confidence: 0.2 }).saleChance).toBe('low');
  });
});
