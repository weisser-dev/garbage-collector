/** Sample items for the dev mock and the tests: one per state. */
import type { Item, Verdict } from '@gc/shared';

const picture = (background: string, shape: string) =>
  `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300" width="400" height="300"><rect width="400" height="300" fill="${background}"/><g fill="#3b3a36">${shape}</g></svg>`)}`;

const camera = picture('#c9b9a0', '<rect x="90" y="100" width="220" height="130" rx="14"/><rect x="150" y="75" width="80" height="30"/><circle cx="200" cy="165" r="52" fill="#8d8d88"/><circle cx="200" cy="165" r="28"/>');
const lamp = picture('#aab8ae', '<path d="M140 70h120l40 90H100z"/><rect x="190" y="160" width="20" height="90"/><rect x="140" y="245" width="120" height="16"/>');
const mug = picture('#bfc3cc', '<rect x="140" y="100" width="110" height="130" rx="10"/><path d="M250 125h25a30 30 0 0 1 0 70h-25v-18h22a12 12 0 0 0 0-34h-22z"/>');
const box = picture('#d3c6b2', '<path d="M90 110h220v130H90zM80 85h240v30H80z"/>');

const offer = (n: number, title: string, priceEur: number, relevant = true, excludedReason?: 'accessory' | 'wanted') => ({
  source: 'kleinanzeigen' as const,
  title,
  priceEur,
  url: `https://www.kleinanzeigen.de/s-anzeige/example/${n}`,
  relevant,
  ...(excludedReason ? { excludedReason } : {}),
});

function make(id: string, minute: number, image: string, extra: Partial<Item>): Item {
  const at = new Date(Date.UTC(2026, 11, 27, 10, minute)).toISOString();
  return { id, batchId: 'mock', createdAt: at, updatedAt: at, status: 'done', originalName: `IMG_${id}.jpg`, imageUrl: image, thumbUrl: image, sources: [], manual: [], ...extra };
}

function priced(id: string, minute: number, image: string, name: string, brand: string, verdict: Verdict, min: number, max: number): Item {
  return make(id, minute, image, {
    identification: {
      name,
      brand,
      model: id === 'green' ? 'AE-1 Program' : undefined,
      category: 'Haushalt',
      condition: 'used',
      conditionNotes: { de: 'Leichte Gebrauchsspuren, soweit sichtbar vollständig.', en: 'Light wear, complete as far as visible.' },
      summary: { de: `Gebrauchter Gegenstand: ${name}.`, en: `Used item: ${name}.` },
      searchQueries: [`${brand} ${name}`, name],
      confidence: verdict === 'green' ? 0.92 : 0.64,
    },
    identifiedBy: { provider: 'claude-cli', model: 'sonnet' },
    sources: [
      {
        source: 'kleinanzeigen',
        status: 'ok',
        query: `${brand} ${name}`,
        totalOffers: 37,
        fetchedAt: '2026-12-27T10:00:00Z',
        searchUrl: 'https://www.kleinanzeigen.de/s-suchanfrage.html',
        comparables: [
          offer(1, `${brand} ${name}, gut erhalten`, min),
          offer(2, `${name} von ${brand} mit Originalverpackung und Anleitung aus Nachlass`, max),
          offer(3, `Tragegurt passend für ${name}`, 4, false, 'accessory'),
          offer(4, `Suche ${brand} ${name}`, 10, false, 'wanted'),
        ],
      },
      { source: 'ebay', status: 'not-configured', comparables: [], fetchedAt: '2026-12-27T10:00:00Z', message: 'eBay API keys are not set.' },
    ],
    valuation: {
      comparableCount: 2,
      offerCount: 37,
      minPriceEur: min,
      maxPriceEur: max,
      medianPriceEur: (min + max) / 2,
      realisticPriceEur: min - 1,
      effectiveThresholdEur: 20,
      verdict,
      saleChance: verdict === 'green' ? 'high' : verdict === 'yellow' ? 'medium' : 'low',
      saleChanceScore: verdict === 'green' ? 0.8 : 0.4,
    },
  });
}

export function sampleItems(): Item[] {
  return [
    make('queued', 9, box, { status: 'queued' }),
    make('identifying', 8, mug, { status: 'identifying' }),
    make('pricing', 7, lamp, {
      status: 'pricing',
      identification: priced('x', 0, lamp, 'Tischlampe', 'Kaiser Idell', 'green', 2, 3).identification,
    }),
    priced('green', 6, camera, 'Spiegelreflexkamera', 'Canon', 'green', 66, 140),
    priced('yellow', 5, lamp, 'Schreibtischlampe Messing', 'Hala', 'yellow', 22, 45),
    priced('red', 4, mug, 'Kaffeebecher', 'Villeroy & Boch', 'red', 5, 12),
    make('unknown', 3, box, { valuation: { comparableCount: 0, offerCount: 0, minPriceEur: 0, maxPriceEur: 0, medianPriceEur: 0, realisticPriceEur: 0, effectiveThresholdEur: 20, verdict: 'unknown', saleChance: 'low', saleChanceScore: 0 } }),
    make('error', 2, box, { status: 'error', error: { code: 'provider-failed', message: 'The model did not return a usable answer.' } }),
  ];
}
