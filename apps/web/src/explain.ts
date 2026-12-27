/** Turns the newer contract fields (checks, valuation basis, escalation, listing) into what the UI shows. */
import type { CheckAnswer, ConditionCheck, Item, Language, Listing, ProviderId, SetComparison, Settings } from '@gc/shared';
import type { Messages } from './i18n';
import { formatNumber, formatPercent, formatPrice, isSet, verdictOf } from './format';

export const providerNames: Record<ProviderId, string> = {
  'claude-cli': 'Claude (CLI)',
  'codex-cli': 'Codex (CLI)',
  ollama: 'Ollama',
  'anthropic-api': 'Anthropic API',
  'openai-compatible': 'OpenAI-compatible',
  mock: 'Mock',
};

export const TITLE_LIMIT = 65;

/** What a quick-check question shows as selected: the user's answer, else what the photos show. */
export function checkSelection(item: Item, check: ConditionCheck): { value?: CheckAnswer; fromPhoto: boolean } {
  const answer = item.checkAnswers[check.id];
  if (answer) return { value: answer, fromPhoto: false };
  return { value: check.seenInPhotos, fromPhoto: check.seenInPhotos !== undefined };
}

/** Worth a look before listing: the price assumes something nobody has tried yet. */
export function needsCheck(item: Item): boolean {
  const verdict = verdictOf(item);
  return (verdict === 'green' || verdict === 'yellow') && (item.valuation?.untestedCheckIds.length ?? 0) > 0;
}

const questionOf = (item: Item, id: string, language: Language) =>
  item.identification?.checks.find((c) => c.id === id)?.question[language] ?? id;

/** Plain sentences saying why the price is what it is. */
export function explainValuation(item: Item, t: Messages, locale: string, language: Language): string[] {
  const v = item.valuation;
  if (!v || item.status !== 'done') return [];
  const lines: string[] = [];
  const priced = v.comparableCount > 0;
  if (v.basis === 'defective') {
    lines.push(t.check.asDefective);
    if (v.basisEstimated) lines.push(t.check.estimated);
  }
  if (priced) {
    for (const a of v.adjustments) {
      lines.push(t.check.discount(formatPercent(a.pct / 100, locale), questionOf(item, a.checkId, language)));
    }
    if (v.adjustments.length) lines.push(t.check.before(formatPrice(v.basePriceEur, locale)));
  }
  if (v.untestedCheckIds.length) {
    lines.push(t.check.untested(v.untestedCheckIds.map((id) => questionOf(item, id, language))));
  }
  return lines;
}

/** The comparison, once the item is done. */
export const comparisonOf = (item: Item) => (item.status === 'done' && isSet(item) ? item.valuation?.setComparison : undefined);

/** "6 × 5 €" with its total, or undefined when no single-piece price was found. */
function piecesMath(c: SetComparison, locale: string): { each: string; total: string } | undefined {
  if (c.piecePriceEur === undefined || c.piecesTotalEur === undefined) return undefined;
  return { each: `${formatNumber(c.pieces, locale)} × ${formatPrice(c.piecePriceEur, locale)}`, total: formatPrice(c.piecesTotalEur, locale) };
}

/** The one line on the result card; only when one way clearly brings more. */
export function setCardLine(item: Item, t: Messages, locale: string): string | undefined {
  const c = comparisonOf(item);
  if (!c || (c.better !== 'set' && c.better !== 'pieces')) return undefined;
  const math = piecesMath(c, locale);
  if (!math) return undefined;
  const set = formatPrice(c.setPriceEur, locale);
  return c.better === 'pieces' ? t.set.cardPieces(math.each, math.total, set) : t.set.cardSet(set, math.each, math.total);
}

/** The conclusion in one plain sentence. */
export function setConclusion(c: SetComparison, t: Messages, locale: string): string {
  const math = piecesMath(c, locale);
  if (!math) return t.set.unknownPieces;
  const set = formatPrice(c.setPriceEur, locale);
  switch (c.better) {
    case 'set':
      return t.set.betterSet(set, math.total);
    case 'pieces':
      return t.set.betterPieces(math.each, math.total, set);
    case 'similar':
      return t.set.similar(set, math.total);
    default:
      return t.set.unknownSet;
  }
}

/** Which model made the call, including the second opinion. */
export function decidedBy(item: Item, t: Messages, locale: string): string | undefined {
  const by = item.identifiedBy;
  if (!by) return undefined;
  const name = (p: { provider: ProviderId; model?: string }) => p.model || providerNames[p.provider];
  const first = by.escalatedFrom;
  return first ? t.item.secondOpinion(name(by), name(first), formatPercent(first.confidence, locale)) : t.item.decidedBy(name(by));
}

/** The "worth it from" price including shipping when the seller pays it. */
export const thresholdOf = (s: Settings) => s.thresholdEur + (s.shippingPaidBy === 'seller' ? s.shippingEur : 0);

/** Everything at once, for the clipboard. German like the listing itself. */
export function listingText(listing: Pick<Listing, 'title' | 'description' | 'priceEur'>): string {
  return `${listing.title}\n\n${listing.description}\n\nPreis: ${formatPrice(listing.priceEur, 'de-DE')}`;
}

export const downloadUrl = (url: string) => (url.startsWith('data:') || url.startsWith('blob:') ? url : `${url}${url.includes('?') ? '&' : '?'}download=1`);

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Plain http on a LAN address has no clipboard API.
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    const done = typeof document.execCommand === 'function' && document.execCommand('copy');
    area.remove();
    return done;
  }
}
