import { createHash } from 'node:crypto';
import type { Provider } from './types.js';

const check = (id: string, de: string, en: string, ifNo: 'defective' | 'discount', discountPct: number | null = null) => ({
  id, question: { de, en }, ifNo, discountPct, seenInPhotos: null as 'yes' | 'no' | null,
});

const SAMPLES = [
  {
    name: 'Zassenhaus Kaffeemühle', brand: 'Zassenhaus', model: null, category: 'Küche', categoryId: 'kitchenware', condition: 'used',
    conditionNotes: { de: 'Leichte Gebrauchsspuren am Holz.', en: 'Light wear on the wood.' },
    summary: { de: 'Handkaffeemühle aus Holz mit Schublade.', en: 'Wooden hand coffee grinder with drawer.' },
    searchQueries: ['zassenhaus kaffeemühle', 'kaffeemühle holz'], confidence: 0.85,
    kind: 'single', pieces: 1, pieceSearchQueries: [] as string[],
    checks: [check('grinder-turns', 'Dreht das Mahlwerk?', 'Does the grinder turn?', 'defective')],
  },
  {
    name: 'Xbox Wireless Controller', brand: 'Microsoft', model: null, category: 'Konsolen', categoryId: 'electronics', condition: 'good',
    conditionNotes: { de: 'Sauber, Funktion nicht prüfbar.', en: 'Clean, function cannot be verified.' },
    summary: { de: 'Kabelloser Controller mit Batteriefach.', en: 'Wireless controller with battery compartment.' },
    searchQueries: ['xbox wireless controller', 'xbox controller'], confidence: 0.95,
    kind: 'single', pieces: 1, pieceSearchQueries: [],
    checks: [
      check('powers-on', 'Geht er an?', 'Does it power on?', 'defective'),
      { ...check('battery-cover', 'Batteriedeckel vorhanden?', 'Battery cover included?', 'discount', 20), seenInPhotos: 'yes' as const },
    ],
  },
  {
    name: 'Besteck-Service versilbert', brand: null, model: null, category: 'Haushalt', categoryId: 'cutlery-silver', condition: 'used',
    conditionNotes: { de: 'Leicht angelaufen.', en: 'Slightly tarnished.' },
    summary: { de: 'Besteck für mehrere Personen.', en: 'Cutlery for several people.' },
    searchQueries: ['besteck versilbert', 'besteck set'], confidence: 0.8,
    kind: 'set', pieces: 24, pieceSearchQueries: [], // forks and spoons have no common price per piece
    checks: [check('complete', 'Ist das Besteck vollständig?', 'Is the set complete?', 'discount', 40)],
  },
];

/** The answer for a lot from an overview photo, and for the model name "mock-set". */
const cups = (pieces: number) => ({
  name: `${pieces} Zinnbecher mit Tiermotiven`, brand: null, model: null, category: 'Haushalt', categoryId: 'metalware', condition: 'used',
  conditionNotes: { de: 'Gleichmäßige Patina.', en: 'Even patina.' },
  summary: { de: `Set aus ${pieces} Zinnbechern mit Relief.`, en: `Set of ${pieces} pewter cups with relief.` },
  searchQueries: [`${pieces} zinnbecher set`, 'zinnbecher set'], confidence: 0.85, checks: [],
  kind: 'set', pieces, pieceSearchQueries: ['zinnbecher tiermotiv', 'zinnbecher'],
});

const found = (label: string, clear: boolean, pieces: number, de: string, en: string, left: number, right: number) => ({
  label, clear, pieces, position: { de, en }, box: { left, top: 0.2, right, bottom: 0.8 },
});

const SHELF = [
  found('Kaffeemühle aus Holz', true, 1, 'ganz links', 'far left', 0.02, 0.22),
  found('6 Zinnbecher mit Tiermotiven', true, 6, '2. von links', '2nd from the left', 0.27, 0.47),
  found('Buch: Ganghofer, Die Martinsklause', true, 1, '3. von links', '3rd from the left', 0.52, 0.72),
  found('Buch, roter Rücken, Titel nicht lesbar', false, 1, 'ganz rechts', 'far right', 0.77, 0.97),
];

/**
 * Deterministic fake for tests and demos. It does not look at the photos:
 *  - identify: a sample chosen by the first photo; the model name "mock-small" reports a confidence of 0.5, so
 *    escalation can be tried; a lot found in an overview photo, or the model name "mock-set", gives a set of cups
 *  - grouping: photos 1+2 are one object, 3 is one, 4+5, 6, ...
 *  - objects: one object; the model name "mock-shelf" finds four, of which the last is not recognisable
 *  - look: never recognises anything
 *  - categories: books and metalware by a word in the name, everything else "other"
 *  - listing: a text built from the facts
 */
export function mock(): Provider {
  return {
    id: 'mock',
    supportsVision: true,
    async availability() {
      return { available: true, detail: 'Demo data; it does not look at the photos' };
    },
    async runJson(req) {
      switch (req.task) {
        case 'relevance':
          return { results: [] };
        case 'grouping': {
          const count = req.images?.length ?? 0;
          const groups = [];
          for (let n = 1; n <= count; n += 3) {
            groups.push({ photos: n + 1 <= count ? [n, n + 1] : [n], certain: true });
            if (n + 2 <= count) groups.push({ photos: [n + 2], certain: true });
          }
          return { groups };
        }
        case 'objects':
          return { objects: req.model === 'mock-shelf' ? SHELF : SHELF.slice(0, 1), truncated: false };
        case 'look':
          return { fragments: [], outcome: 'unreadable', label: 'Buch, roter Rücken, Titel nicht lesbar' };
        case 'categories': {
          const items = JSON.parse(req.prompt) as { id: number; name: string }[];
          const pick = (name: string) => (/^buch|roman/i.test(name) ? 'books' : /zinn|messing/i.test(name) ? 'metalware' : 'other');
          return { items: items.map(({ id, name }) => ({ id, categoryId: pick(name) })) };
        }
        case 'listing': {
          const facts = JSON.parse(req.prompt) as { name: string; summary: string; conditionNotes: string };
          return { title: facts.name, description: `Verkaufe ${facts.name}.\n${facts.summary}\n${facts.conditionNotes}` };
        }
        case 'identify': {
          // focusInstruction() puts the finder's count into the prompt.
          const lot = Number(/"pieces":(\d+)/.exec(req.prompt)?.[1] ?? 1);
          if (lot > 1 || req.model === 'mock-set') return cups(lot > 1 ? lot : 6);
          const hash = createHash('sha256').update(req.images?.[0] ?? '').digest();
          const sample = SAMPLES[hash[0]! % SAMPLES.length]!;
          return req.model === 'mock-small' ? { ...sample, confidence: 0.5 } : sample;
        }
      }
    },
  };
}
