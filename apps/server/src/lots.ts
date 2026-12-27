import type { Identification, ObjectFocus } from '@gc/shared';

/**
 * What one offer has to consist of to count as comparable. A set and one piece of it are priced from different
 * searches, and an offer for the other kind must never slip in: the lowest price decides, so a single cup among the
 * offers for six cups would make the whole set look worthless.
 */
export type Wanted =
  | { offer: 'single' }
  | { offer: 'set'; pieces: number }
  | { offer: 'piece'; ofSetOf: number; query: string };

type Kind = Pick<Identification, 'kind' | 'pieces' | 'pieceSearchQueries'>;

/** Number of pieces of a set, undefined for a single thing. Items of older versions have no kind and are single. */
export function setPieces(identification: Kind | undefined): number | undefined {
  if (identification?.kind !== 'set') return undefined;
  return Math.max(1, identification.pieces ?? 1);
}

/** Queries for one piece, empty when there is nothing to compare. */
export function pieceQueries(identification: Kind | undefined): string[] {
  return identification?.kind === 'set' ? (identification.pieceSearchQueries ?? []) : [];
}

/** What the main lookup looks for. Without a kind (older items), the number of pieces the finder saw still counts. */
export function wantedOffer(identification: Kind, focus: ObjectFocus | undefined): Wanted {
  const pieces = identification.kind === undefined ? (focus?.pieces ?? 1) : (setPieces(identification) ?? 1);
  return pieces > 1 || identification.kind === 'set' ? { offer: 'set', pieces } : { offer: 'single' };
}

// \b does not know umlauts, so words are delimited by "no letter or digit".
const START = '(?<![\\p{L}\\p{N}.,/])';
const END = '(?![\\p{L}\\p{N}])';
const re = (source: string, flags = '') => new RegExp(source, `iu${flags}`);

const VOLUME = '(?:band|bände|bd|bde|teil|teile|vol)\\.?';
const VOLUME_RANGE = re(`${START}${VOLUME}\\s*(\\d{1,3})\\s*(?:-|–|bis)\\s*(\\d{1,3})${END}`);
const ONE_VOLUME = re(`${START}(?:band|bd|vol)\\.?\\s*\\d{1,3}${END}(?!\\s*(?:[-–,+&/]|und|bis|\\d))`, 'g');
const PARTS = re(`${START}(\\d{1,3})[\\s-]*(?:teilig\\p{L}*|tlg|teile)${END}`);
const COUNTED = re(`${START}(\\d{1,3})(?:\\s*(?:stk|stück|bände|stücke)${END}|[\\s-]*er[\\s-]*(?:set|satz|pack)|\\s*[x×]\\s*(?=\\p{L}))`);
const UNITS =
  'cm|mm|ml|cl|liter|ltr|kg|gramm|watt|volt|zoll|jahre?n?|personen|pers|karat|euro|eur|mark|reichsmark|pfennig|cent|monate|gang|punkt|uhr';
const LEADING = re(`(?:^|${START}(?:set|satz|konvolut)(?:\\s+(?:von|mit|aus))?\\s+)(\\d{1,2})\\s+(?!(?:${UNITS})${END})\\p{L}{3,}`);
const WORDS = ['ein', 'zwei', 'drei', 'vier', 'fünf', 'sechs', 'sieben', 'acht', 'neun', 'zehn', 'elf', 'zwölf'];
const LEADING_WORD = re(`^(${WORDS.join('|')})(?:e[rsn]?)?\\s+\\p{L}{3,}`);
const LOT = re(`${START}(?:konvolut|sammlung|sammlungsauflösung)${END}`);
const EACH = re(`${START}(?:(?:je|pro)\\s*(?:stück|stk|teil|band)|stückpreis|einzelpreis)${END}`);

/** Number of pieces a listing title states in plain words or figures; undefined when it does not. */
export function statedPieces(title: string): number | undefined {
  const range = VOLUME_RANGE.exec(title);
  if (range) {
    const count = Number(range[2]) - Number(range[1]) + 1;
    return count > 1 ? count : undefined;
  }
  // "2-teilig" is usually one piece made of parts (cup and saucer).
  const parts = Number(PARTS.exec(title)?.[1] ?? 0);
  if (parts >= 4) return parts;
  const counted = COUNTED.exec(title)?.[1] ?? LEADING.exec(title)?.[1];
  if (counted && Number(counted) > 0) return Number(counted);
  const word = LEADING_WORD.exec(title)?.[1];
  if (word) return WORDS.indexOf(word.toLowerCase()) + 1;
  return [...title.matchAll(ONE_VOLUME)].length === 1 ? 1 : undefined;
}

/**
 * Safety net below the relevance check of the model, which can fail, be switched off or overlook something: finds
 * only offers whose title plainly states the wrong quantity. Counting is fuzzy (six cups with saucers are 6 or 12
 * pieces), so everything in between is left to the model.
 */
export function wrongQuantity(title: string, wanted: Wanted): boolean {
  if (wanted.offer === 'single') return false;
  const each = EACH.test(title);
  const count = statedPieces(title);
  if (wanted.offer === 'set') return each || (count !== undefined && count <= Math.max(1, wanted.pieces / 3));
  return !each && ((count !== undefined && count > 1) || LOT.test(title));
}
