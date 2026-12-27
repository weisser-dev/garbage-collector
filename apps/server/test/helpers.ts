import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Comparable, SourceResult } from '@gc/shared';
import { afterEach } from 'vitest';

const cleanups: (() => unknown)[] = [];
export const cleanup = (fn: () => unknown) => cleanups.push(fn);
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gc-test-'));
  cleanup(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export const comparable = (priceEur: number, extra: Partial<Comparable> = {}): Comparable => ({
  source: 'kleinanzeigen',
  title: `Listing ${priceEur}`,
  priceEur,
  url: `https://example.test/${priceEur}`,
  relevant: true,
  ...extra,
});

export const sourceResult = (prices: number[], extra: Partial<SourceResult> = {}): SourceResult => ({
  source: 'kleinanzeigen',
  status: 'ok',
  comparables: prices.map((p) => comparable(p)),
  totalOffers: prices.length,
  fetchedAt: '2026-01-01T00:00:00.000Z',
  ...extra,
});
