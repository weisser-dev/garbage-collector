import { CATEGORIES, type Item } from '@gc/shared';
import { setPieces } from './lots.js';

const COLUMNS: [string, (i: Item) => string | number | undefined][] = [
  ['id', (i) => i.id],
  ['batch_id', (i) => i.batchId],
  ['created_at', (i) => i.createdAt],
  ['status', (i) => i.status],
  ['file_name', (i) => i.originalName],
  ['photo_count', (i) => i.photos.length],
  ['found_as', (i) => i.focus?.label],
  ['from_photo', (i) => i.focus?.fromPhoto],
  ['name', (i) => i.identification?.name],
  ['brand', (i) => i.identification?.brand],
  ['model', (i) => i.identification?.model],
  ['category', (i) => i.identification?.category],
  ['category_id', (i) => i.identification?.categoryId],
  ['category_label_de', (i) => CATEGORIES.find((c) => c.id === i.identification?.categoryId)?.de],
  ['kind', (i) => i.identification && (i.identification.kind ?? 'single')],
  ['pieces', (i) => i.identification && (setPieces(i.identification) ?? 1)],
  ['condition', (i) => i.identification?.condition],
  ['summary_de', (i) => i.identification?.summary.de],
  ['summary_en', (i) => i.identification?.summary.en],
  ['confidence', (i) => i.identification?.confidence],
  ['verdict', (i) => i.valuation?.verdict],
  ['realistic_price_eur', (i) => priced(i)?.realisticPriceEur],
  ['min_price_eur', (i) => priced(i)?.minPriceEur],
  ['median_price_eur', (i) => priced(i)?.medianPriceEur],
  ['max_price_eur', (i) => priced(i)?.maxPriceEur],
  ['threshold_eur', (i) => i.valuation?.effectiveThresholdEur],
  ['comparables', (i) => i.valuation?.comparableCount],
  ['offers', (i) => i.valuation?.offerCount],
  ['sale_chance', (i) => priced(i)?.saleChance],
  ['sale_chance_score', (i) => priced(i)?.saleChanceScore],
  ['price_basis', (i) => priced(i) && `${i.valuation!.basis}${i.valuation!.basisEstimated ? ' (estimated)' : ''}`],
  ['base_price_eur', (i) => priced(i)?.basePriceEur],
  ['price_adjustments', (i) => priced(i)?.adjustments.map((a) => `${a.checkId}: ${a.pct} % off`).join('; ')],
  ['piece_price_eur', (i) => i.valuation?.setComparison?.piecePriceEur],
  ['pieces_total_eur', (i) => i.valuation?.setComparison?.piecesTotalEur],
  ['better', (i) => i.valuation?.setComparison?.better],
  ['untested_checks', (i) => i.valuation?.untestedCheckIds.join('; ')],
  ['listing_title', (i) => i.listing?.title],
  ['listing_price_eur', (i) => i.listing?.priceEur],
  ['error', (i) => i.error?.message],
];

/** Prices are zero placeholders when there are no comparables; leave those cells empty. */
const priced = (i: Item) => (i.valuation?.comparableCount ? i.valuation : undefined);

function cell(value: string | number | undefined): string {
  if (value === undefined) return '';
  if (typeof value === 'number') return String(value);
  // A leading =, +, - or @ would run as a formula in a spreadsheet.
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/** RFC 4180, with a BOM so that Excel reads umlauts correctly. */
export function toCsv(items: Item[]): string {
  const rows = [COLUMNS.map(([name]) => name), ...items.map((i) => COLUMNS.map(([, get]) => cell(get(i))))];
  return `\uFEFF${rows.map((r) => r.join(',')).join('\r\n')}\r\n`;
}
