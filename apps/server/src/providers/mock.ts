import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Provider } from './types.js';

const SAMPLES = [
  {
    name: 'Zassenhaus Kaffeemühle', brand: 'Zassenhaus', model: null, category: 'Küche', condition: 'used',
    conditionNotes: { de: 'Leichte Gebrauchsspuren am Holz.', en: 'Light wear on the wood.' },
    summary: { de: 'Handkaffeemühle aus Holz mit Schublade.', en: 'Wooden hand coffee grinder with drawer.' },
    searchQueries: ['zassenhaus kaffeemühle', 'kaffeemühle holz'], confidence: 0.8,
  },
  {
    name: 'Bosch PSB 500 RE Schlagbohrmaschine', brand: 'Bosch', model: 'PSB 500 RE', category: 'Elektrowerkzeug',
    condition: 'good',
    conditionNotes: { de: 'Sauber, Funktion nicht prüfbar.', en: 'Clean, function cannot be verified.' },
    summary: { de: 'Kabelgebundene Schlagbohrmaschine.', en: 'Corded impact drill.' },
    searchQueries: ['bosch psb 500 schlagbohrmaschine', 'bosch schlagbohrmaschine'], confidence: 0.95,
  },
  {
    name: 'Alte Milchkanne aus Aluminium', brand: null, model: null, category: 'Landwirtschaft', condition: 'used',
    conditionNotes: { de: 'Dellen und Patina.', en: 'Dents and patina.' },
    summary: { de: 'Milchkanne mit Deckel und Henkel.', en: 'Milk churn with lid and handle.' },
    searchQueries: ['milchkanne aluminium alt', 'milchkanne deko'], confidence: 0.6,
  },
];

/** Deterministic fake for tests and demos: the same photo always gives the same sample. */
export function mock(): Provider {
  return {
    id: 'mock',
    supportsVision: true,
    async availability() {
      return { available: true, detail: 'Demo data; it does not look at the photo' };
    },
    async runJson(req) {
      if (req.task === 'relevance') return { results: [] };
      const bytes = req.imagePath ? await readFile(req.imagePath) : Buffer.alloc(0);
      return SAMPLES[createHash('sha256').update(bytes).digest()[0]! % SAMPLES.length];
    },
  };
}
