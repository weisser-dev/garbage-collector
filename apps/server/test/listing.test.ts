import type { CheckAnswer, Identification } from '@gc/shared';
import { DEFAULT_SETTINGS } from '@gc/shared';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { finishListing, listingFacts, unsupportedClaims } from '../src/listing.js';
import { Providers } from '../src/providers/index.js';
import { loadSkills } from '../src/skill.js';

const question = (de: string) => ({ de, en: de });
const identification: Identification = {
  name: 'Xbox Controller', category: 'Konsolen', condition: 'good', conditionNotes: question('Sauber.'), summary: question('Controller.'),
  searchQueries: ['xbox controller'], confidence: 0.9,
  checks: [
    { id: 'power', question: question('Geht er an?'), ifNo: 'defective' },
    { id: 'cover', question: question('Deckel da?'), ifNo: 'discount', discountPct: 20, seenInPhotos: 'yes' },
  ],
};
const state = (checkAnswers: Record<string, CheckAnswer> = {}) => ({ identification, checkAnswers });
const text = (description: string, title = 'Xbox Controller') => ({ title, description });

describe('listing facts', () => {
  it('tells tested, seen and unchecked apart', () => {
    const answers = (a: Record<string, CheckAnswer>) => listingFacts(identification, a).checks.map((c) => c.answer);
    expect(answers({})).toEqual(['not checked', 'yes, visible in a photo']);
    expect(answers({ power: 'yes', cover: 'no' })).toEqual(['yes, confirmed by the seller', 'no']);
    expect(answers({ cover: 'unknown' })).toEqual(['not checked', 'not checked']);
  });
});

describe('sets', () => {
  const set = (pieces: number) => ({ ...state({ power: 'yes' }), identification: { ...identification, kind: 'set' as const, pieces } });
  it('tells the writer the number of pieces, and only for sets', () => {
    expect(listingFacts(set(6).identification, {})).toMatchObject({ setOfPieces: 6 });
    expect(listingFacts(identification, {})).not.toHaveProperty('setOfPieces');
  });
  it('makes sure that the title says it', () => {
    const title = (t: string, pieces = 6) => finishListing(text('Schön.', t), set(pieces)).title;
    expect(title('Zinnbecher mit Hirsch')).toBe('6er-Set Zinnbecher mit Hirsch');
    expect(['6 Zinnbecher', 'Kaffeeservice Goldrand', 'Zinnbecher Set'].map((t) => title(t))).toEqual(['6 Zinnbecher', 'Kaffeeservice Goldrand', 'Zinnbecher Set']);
    expect(title('Becher um 1960')).toBe('6er-Set Becher um 1960');
    expect(title(`Zinnbecher ${'x'.repeat(50)}`).length).toBeLessThanOrEqual(65);
  });
});

describe('unsupported claims', () => {
  it.each(['Funktioniert einwandfrei.', 'Voll funktionsfähig!', 'Er ist wie neu.', 'Neuwertiger Controller'])('finds "%s"', (d) => {
    expect(unsupportedClaims(text(d), state())).toHaveLength(1);
  });
  it.each(['Die Funktion wurde nicht geprüft.', 'Nicht getestet und ohne Kabel.', 'Neue Batterien fehlen.'])('accepts "%s"', (d) => {
    expect(unsupportedClaims(text(d), state())).toEqual([]);
  });
  it('accepts a confirmed function and a new item', () => {
    expect(unsupportedClaims(text('Funktioniert einwandfrei.'), state({ power: 'yes' }))).toEqual([]);
    expect(unsupportedClaims(text('Wie neu.'), { identification: { ...identification, condition: 'new' }, checkAnswers: {} })).toEqual([]);
  });
});

describe('finishListing', () => {
  it('cuts long titles at a word', () => {
    const { title } = finishListing(text('x nicht getestet', 'Microsoft Xbox Series Wireless Controller Starfield Limited Edition weiß rot'), state());
    expect(title).toBe('Microsoft Xbox Series Wireless Controller Starfield Limited');
  });
  it('adds a missing statement about function or defect', () => {
    expect(finishListing(text('Schön.'), state()).description).toMatch(/nicht geprüft\.$/);
    expect(finishListing(text('Ungetestet.'), state()).description).toBe('Ungetestet.');
    expect(finishListing(text('Schön.'), state({ power: 'no' })).description).toMatch(/defekt\.$/);
    expect(finishListing(text('Schön.'), state({ power: 'yes' })).description).toBe('Schön.');
  });
});

describe('writing', () => {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.ai.text = { provider: 'ollama', model: 'm' };
  function setup(...drafts: string[]) {
    const prompts: string[] = [];
    const providers = new Providers({
      env: {}, skills: loadSkills(loadConfig({}).skillsDir), timeoutMs: 1000,
      fetch: async (_url, init) => {
        prompts.push((JSON.parse(String(init!.body)) as { messages: { content: string }[] }).messages[1]!.content);
        return Response.json({ message: { content: JSON.stringify(text(drafts[prompts.length - 1]!)) } });
      },
    });
    return { prompts, run: () => providers.writeListing(identification, {}, settings, new AbortController().signal) };
  }
  it('sends a dishonest draft back once', async () => {
    const { prompts, run } = setup('Funktioniert einwandfrei.', 'Ungetestet.');
    expect(await run()).toMatchObject({ text: { description: 'Ungetestet.' }, generatedBy: { provider: 'ollama', model: 'm' } });
    expect(prompts[1]).toContain('rejectedClaimsInYourLastDraft');
  });
  it('gives up after the second one', async () => {
    await expect(setup('Wie neu.', 'Neuwertig.').run()).rejects.toMatchObject({ code: 'listing_not_honest' });
  });
});
