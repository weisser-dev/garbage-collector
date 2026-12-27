import type { CheckAnswer, Identification, Item, ObjectFocus } from '@gc/shared';
import { setPieces } from './lots.js';
import type { ListingText } from './skill.js';

export const MAX_TITLE = 65;
export const MAX_DESCRIPTION = 4000;

/** What the model may use. Everything it is not told here, it must not claim. */
export function listingFacts(identification: Identification, answers: Record<string, CheckAnswer>, focus?: ObjectFocus) {
  const { name, brand, model, category, condition, conditionNotes, summary, confidence, checks } = identification;
  return {
    name,
    brand: brand ?? null,
    model: model ?? null,
    category,
    confidence,
    ...((setPieces(identification) ?? 1) > 1 && { setOfPieces: setPieces(identification) }),
    condition,
    conditionNotes: conditionNotes.de,
    summary: summary.de,
    // Set when a photo of the ad also shows things that are not part of the offer.
    ...(focus && { oneOfSeveralInPhoto: { label: focus.label, pieces: focus.pieces } }),
    checks: checks.map((c) => ({
      question: c.question.de,
      answer: describeAnswer(answers[c.id], c.seenInPhotos),
      ifNo: c.ifNo === 'defective' ? 'item is broken' : 'worth less',
    })),
  };
}

function describeAnswer(answer: CheckAnswer | undefined, seen: 'yes' | 'no' | undefined): string {
  if (answer === 'yes') return 'yes, confirmed by the seller';
  if (answer === 'no') return 'no';
  if (answer === 'unknown' || !seen) return 'not checked';
  return seen === 'yes' ? 'yes, visible in a photo' : 'no';
}

const LIKE_NEW = /\b(neuwertig\w*|(?:so gut )?wie neu|fabrikneu\w*|nagelneu\w*)\b/i;
const WORKS =
  /\b(funktioniert (?:einwandfrei|tadellos|perfekt|problemlos|super|gut)|voll(?:ständig)? funktions(?:fähig|tüchtig)\w*|technisch einwandfrei\w*|funktion geprüft|(?<!nicht |un)getestet und)\b/i;
const UNCHECKED = /(nicht|un)\s?-?(getestet|geprüft|prüfbar|überprüft)|nicht (testen|prüfen)|keine funktionsprüfung/i;
const BROKEN = /defekt|kaputt|bastler|ersatzteil|funktioniert nicht|geht nicht|ohne funktion|nicht funktionsfähig/i;

type State = Pick<Item, 'checkAnswers'> & { identification: Identification };

const functionChecks = ({ identification, checkAnswers }: State) =>
  identification.checks
    .filter((c) => c.ifNo === 'defective')
    .map((c) => ({ answer: checkAnswers[c.id] ?? c.seenInPhotos, confirmed: checkAnswers[c.id] === 'yes' }));

/** Claims the facts do not support. A prompt alone does not guarantee an honest text, so it is checked. */
export function unsupportedClaims(text: ListingText, state: State): string[] {
  const all = `${text.title}\n${text.description}`;
  const problems: string[] = [];
  const likeNew = LIKE_NEW.exec(all);
  if (likeNew && state.identification.condition !== 'new') problems.push(`"${likeNew[0]}": the item is used`);
  const works = WORKS.exec(all);
  if (works && !functionChecks(state).some((c) => c.confirmed)) {
    problems.push(`"${works[0]}": the seller has not confirmed that it works`);
  }
  return problems;
}

const SAYS_SET = /set\b|service|satz\b|konvolut|sammlung|teilig|tlg|bände|\bband \d+\s?(?:-|–|bis)|\bpaar\b/i;

/** A buyer must see in the title that the price is for several pieces. */
function titleForSet(title: string, pieces: number | undefined): string {
  if (!pieces || pieces < 2 || SAYS_SET.test(title) || new RegExp(`(?<!\\d)${pieces}(?!\\d)`).test(title)) return title;
  return `${pieces}er-Set ${title}`;
}

/** Cuts the title at a word, names the number of pieces of a set if the model did not, and adds the statement about function if the model left it out. */
export function finishListing(text: ListingText, state: State): ListingText {
  let title = titleForSet(text.title, setPieces(state.identification));
  if (title.length > MAX_TITLE) {
    const cut = title.slice(0, MAX_TITLE + 1);
    title = cut.slice(0, cut.lastIndexOf(' ') > 30 ? cut.lastIndexOf(' ') : MAX_TITLE).replace(/[\s,;:–|/-]+$/, '');
  }
  let description = text.description.slice(0, MAX_DESCRIPTION - 100);
  const checks = functionChecks(state);
  if (checks.some((c) => c.answer === 'no')) {
    if (!BROKEN.test(`${title}\n${description}`)) description += '\n\nDer Artikel ist defekt.';
  } else if (checks.some((c) => c.answer !== 'yes') && !UNCHECKED.test(description)) {
    description += '\n\nDie Funktion wurde nicht geprüft.';
  }
  return { title, description };
}
