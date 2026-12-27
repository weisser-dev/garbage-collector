/** Sample items for the dev mock and the tests: one per state. */
import type { CategoryId, Comparable, Item, Photo, SetComparison, SourceResult, Verdict } from '@gc/shared';

const picture = (background: string, shape: string) =>
  `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 300" width="400" height="300"><rect width="400" height="300" fill="${background}"/><g fill="#3b3a36">${shape}</g></svg>`)}`;

export const enhancedPicture = picture('#f3efe6', '<rect x="90" y="100" width="220" height="130" rx="14"/><circle cx="200" cy="165" r="52" fill="#8d8d88"/>');

const cutlery = picture('#b9c2c4', '<path d="M120 60v180h18V140c20-8 20-60 0-80zM190 60v70a18 18 0 0 0 12 17v93h18v-93a18 18 0 0 0 12-17V60h-10v60h-6V60h-10v60h-6V60zM270 60c-28 0-28 70-6 80v100h14V140c24-10 20-80-8-80z"/>');
const ipod = picture('#cdbfc4', '<rect x="140" y="40" width="120" height="220" rx="18"/><rect x="155" y="56" width="90" height="80" fill="#8d8d88"/><circle cx="200" cy="195" r="42" fill="#e8e6e0"/>');
const pad = picture('#b6c4b4', '<path d="M110 100h180c45 0 65 140 35 145s-55-55-80-55h-90c-25 0-50 60-80 55s-10-145 35-145z"/>');

export const photo = (id: string, image: string, name = `IMG_${id}.jpg`): Photo => ({ id, originalName: name, imageUrl: image, thumbUrl: image });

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
  return { id, batchId: 'mock', createdAt: at, updatedAt: at, status: 'done', originalName: `IMG_${id}.jpg`, imageUrl: image, thumbUrl: image, photos: [photo(`${id}-1`, image)], checkAnswers: {}, sources: [], manual: [], ...extra };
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
      confidence: verdict === 'green' ? 0.92 : 0.84,
      checks: [],
      kind: 'single',
      pieces: 1,
    },
    identifiedBy: { provider: 'claude-cli', model: 'haiku' },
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
      basis: 'working',
      basePriceEur: min - 1,
      adjustments: [],
      untestedCheckIds: [],
    },
  });
}

/** Rough imitation of the server's set comparison. */
export function compareSet(setPriceEur: number, pieces: number, sources: SourceResult[], thresholdEur = 20): SetComparison {
  const offers: Comparable[] = sources.flatMap((s) => s.comparables).filter((c) => c.relevant);
  const base = { pieces, setPriceEur, pieceComparableCount: offers.length };
  if (offers.length === 0) return { ...base, better: 'unknown' };
  const piecePriceEur = Math.max(1, Math.min(...offers.map((c) => c.priceEur)) - 1);
  const piecesTotalEur = piecePriceEur * pieces;
  const clearly = (a: number, b: number) => a >= b * 1.15 && a - b >= 3;
  return {
    ...base,
    piecePriceEur,
    piecesTotalEur,
    better: clearly(piecesTotalEur, setPriceEur) ? 'pieces' : clearly(setPriceEur, piecesTotalEur) ? 'set' : 'similar',
    pieceBelowThreshold: piecePriceEur < thresholdEur * 0.8,
  };
}

/** A set of six with offers for one piece; `piece` is the cheapest of them. */
function setItem(id: string, minute: number, image: string, name: string, brand: string, piece: number): Item {
  const item = priced(id, minute, image, name, brand, 'red', 15, 28);
  item.identification = { ...item.identification!, kind: 'set', pieces: 6, pieceSearchQueries: [`${brand} ${name} einzeln`] };
  const single = (n: number, title: string, price: number, relevant = true) => ({ ...offer(n, title, price, relevant), url: `https://www.kleinanzeigen.de/s-anzeige/example/${id}-${n}` });
  item.pieceSources = [
    {
      source: 'kleinanzeigen',
      status: 'ok',
      query: `${brand} ${name} einzeln`,
      totalOffers: 12,
      fetchedAt: '2026-12-27T10:00:00Z',
      searchUrl: 'https://www.kleinanzeigen.de/s-suchanfrage.html',
      comparables: [single(1, `Ein Stück ${brand} ${name}`, piece), single(2, `${brand} ${name}, einzelnes Teil`, piece + 2), single(3, `6 × ${name} im Karton`, 25, false)],
    },
  ];
  item.valuation = { ...item.valuation!, setComparison: compareSet(14, 6, item.pieceSources) };
  return item;
}

const glasses = picture('#c4ccc0', [50, 170, 290].map((x) => `<path d="M${x} 70h60c0 60-10 80-24 86v60h18v12h-48v-12h18v-60c-14-6-24-26-24-86z"/>`).join(''));

/** Electronics with several photos, open questions and a second opinion. */
function ipodItem(): Item {
  const item = priced('ipod', 12, ipod, 'iPod Classic 80 GB', 'Apple', 'green', 60, 95);
  item.photos = [photo('ipod-1', ipod), photo('ipod-2', enhancedPicture), photo('ipod-3', box), photo('ipod-4', ipod)];
  item.identification!.confidence = 0.91;
  item.identification!.checks = [
    { id: 'powers-on', question: { de: 'Geht er an?', en: 'Does it power on?' }, ifNo: 'defective' },
    { id: 'cable', question: { de: 'Ladekabel dabei?', en: 'Charging cable included?' }, ifNo: 'discount', discountPct: 20, seenInPhotos: 'no' },
  ];
  item.identifiedBy = { provider: 'claude-cli', model: 'sonnet', escalatedFrom: { provider: 'claude-cli', model: 'haiku', confidence: 0.62 } };
  item.valuation = { ...item.valuation!, realisticPriceEur: 47, basePriceEur: 59, adjustments: [{ checkId: 'cable', pct: 20 }], untestedCheckIds: ['powers-on'] };
  return item;
}

function cutleryItem(): Item {
  const item = priced('cutlery', 11, cutlery, 'Besteck-Set 30-teilig', 'WMF', 'yellow', 23, 80);
  item.photos = [photo('cutlery-1', cutlery), photo('cutlery-2', box), photo('cutlery-3', cutlery)];
  item.identification = { ...item.identification!, kind: 'set', pieces: 30, pieceSearchQueries: [] };
  item.groupingNote = 'Not sure whether the third photo belongs to this set.';
  item.identification!.checks = [{ id: 'complete', question: { de: 'Vollständig?', en: 'Complete?' }, ifNo: 'discount', discountPct: 30 }];
  return item;
}

function controllerItem(): Item {
  const item = priced('controller', 10, pad, 'Xbox Controller', 'Microsoft', 'red', 13, 30);
  item.identification!.checks = [{ id: 'powers-on', question: { de: 'Geht er mit Batterien an?', en: 'Does it turn on with batteries?' }, ifNo: 'defective' }];
  item.checkAnswers = { 'powers-on': 'no' };
  item.valuation = { ...item.valuation!, realisticPriceEur: 5, basePriceEur: 5, basis: 'defective', basisEstimated: true };
  return item;
}

const spine = (colour: string) => picture('#d3c6b2', `<rect x="165" y="30" width="70" height="240" rx="6" fill="${colour}"/><rect x="175" y="60" width="50" height="60" fill="#e8e6e0"/>`);
const shelf = picture(
  '#d3c6b2',
  ['#7a3b30', '#2f4a44', '#8a6a2a', '#44506b', '#5b3a55', '#3b3a36'].map((c, i) => `<rect x="${50 + i * 52}" y="${60 + (i % 3) * 12}" width="42" height="${190 - (i % 3) * 12}" fill="${c}"/>`).join('') +
    '<rect x="30" y="250" width="340" height="16"/>',
);

export interface Overview {
  /** Prefix of the item ids, also the groupId. */
  groupId: string;
  batchId: string;
  createdAt: string;
  image: string;
  fromPhoto: string;
}

export const sampleOverview: Overview = { groupId: 'shelf', batchId: 'mock', createdAt: '2026-12-27T10:15:00.000Z', image: shelf, fromPhoto: 'IMG_regal.jpg' };

/** What one overview photo of a shelf turns into: books, a lot of cups and one thing nobody could read. */
export function objectItems(from: Overview): Item[] {
  const objects = [
    { label: 'Buch: Ganghofer, Die Martinsklause', position: { de: '2. Buchrücken von links', en: '2nd spine from the left' }, pieces: 1, cover: spine('#7a3b30'), found: priced('green', 0, shelf, 'Ganghofer: Die Martinsklause', 'Knaur', 'green', 26, 40) },
    { label: 'Buch: Karl May, Winnetou I', position: { de: '3. Buchrücken von links', en: '3rd spine from the left' }, pieces: 1, cover: spine('#2f4a44'), found: priced('yellow', 0, shelf, 'Karl May: Winnetou I', 'Bamberg', 'yellow', 21, 30) },
    { label: '6 Zinnbecher', position: { de: 'rechts auf dem unteren Brett', en: 'right end of the lower board' }, pieces: 6, cover: mug, found: priced('red', 0, shelf, 'Zinnbecher, 6 Stück', 'Zinn', 'red', 9, 25) },
    { label: 'Buch mit unleserlichem Rücken', position: { de: 'ganz rechts, im Schatten', en: 'far right, in the shadow' }, pieces: 1, cover: spine('#3b3a36'), found: undefined },
  ];
  return objects.map(({ label, position, pieces, cover, found }, index) => {
    const id = `${from.groupId}-${index + 1}`;
    const kind: [CategoryId, string] = index < 2 ? ['books', 'Roman'] : ['metalware', 'Zinnbecher'];
    const photos = [photo(`${id}-cut`, cover), photo(`${id}-all`, from.image, from.fromPhoto)];
    const base: Item = found ?? make(id, 0, cover, { status: 'error', error: { code: 'needs_closeup', message: 'The object could not be recognised.' } });
    return {
      ...base,
      identification: base.identification && { ...categorised(base, kind).identification!, model: undefined, kind: pieces > 1 ? 'set' : 'single', pieces, pieceSearchQueries: [] },
      id,
      batchId: from.batchId,
      createdAt: from.createdAt,
      updatedAt: from.createdAt,
      originalName: photos[0]!.originalName,
      imageUrl: cover,
      thumbUrl: cover,
      photos,
      focus: { label, position, pieces, fromPhoto: from.fromPhoto, groupId: from.groupId, ofTotal: objects.length },
    };
  });
}

/** Fixed category and free-text kind of the samples. The controller has none, like an item of an older version. */
const kinds: Record<string, [CategoryId | undefined, string]> = {
  ipod: ['electronics', 'MP3-Player'],
  cutlery: ['cutlery-silver', 'Besteck'],
  controller: [undefined, 'Gamepad'],
  pricing: ['lamps', 'Tischlampe'],
  green: ['photo-optics', 'Kamera'],
  yellow: ['lamps', 'Schreibtischlampe'],
  red: ['porcelain-ceramics', 'Becher'],
  glasses: ['glass-crystal', 'Weinglas'],
  cups: ['porcelain-ceramics', 'Tasse'],
};

function categorised(item: Item, kind = kinds[item.id]): Item {
  if (!item.identification || !kind) return item;
  return { ...item, identification: { ...item.identification, categoryId: kind[0], category: kind[1] } };
}

export function sampleItems(): Item[] {
  return uncategorisedSamples().map((item) => categorised(item));
}

function uncategorisedSamples(): Item[] {
  return [
    ipodItem(),
    cutleryItem(),
    controllerItem(),
    make('waiting', 14, box, { status: 'waiting', batchId: 'left-over' }),
    make('grouping', 13, cutlery, { status: 'grouping', batchId: 'sorting' }),
    make('queued', 9, box, { status: 'queued' }),
    make('identifying', 8, mug, { status: 'identifying' }),
    make('pricing', 7, lamp, {
      status: 'pricing',
      identification: priced('x', 0, lamp, 'Tischlampe', 'Kaiser Idell', 'green', 2, 3).identification,
    }),
    priced('green', 6, camera, 'Spiegelreflexkamera', 'Canon', 'green', 66, 140),
    priced('yellow', 5, lamp, 'Schreibtischlampe Messing', 'Hala', 'yellow', 22, 45),
    priced('red', 4, mug, 'Kaffeebecher', 'Villeroy & Boch', 'red', 5, 12),
    make('unknown', 3, box, { valuation: { comparableCount: 0, offerCount: 0, minPriceEur: 0, maxPriceEur: 0, medianPriceEur: 0, realisticPriceEur: 0, effectiveThresholdEur: 20, verdict: 'unknown', saleChance: 'low', saleChanceScore: 0, basis: 'working', basePriceEur: 0, adjustments: [], untestedCheckIds: [] } }),
    make('error', 2, box, { status: 'error', error: { code: 'provider-failed', message: 'The model did not return a usable answer.' } }),
  ];
}

/** Two sets of six: one worth more piece by piece, one worth more as a lot. */
export function setItems(): Item[] {
  return [setItem('glasses', 16, glasses, 'Römer Weingläser', 'Nachtmann', 6), setItem('cups', 15, mug, 'Kaffeetassen', 'Winterling', 2)].map((item) => categorised(item));
}

/** A large stock for trying out filters and speed (`?many=350`): shelf photos of nine objects, a few without category. */
export function manyItems(count: number): Item[] {
  const kindsOfThing: [CategoryId, string, string][] = [
    ['books', 'Roman', spine('#7a3b30')],
    ['books', 'Sachbuch', spine('#44506b')],
    ['porcelain-ceramics', 'Vase', mug],
    ['glass-crystal', 'Glas', glasses],
    ['metalware', 'Zinnteller', mug],
    ['lamps', 'Lampe', lamp],
    ['electronics', 'Radio', ipod],
    ['toys', 'Modellauto', box],
    ['decoration', 'Figur', box],
    ['media', 'Schallplatte', box],
    ['other', 'Kiste', box],
  ];
  const verdicts = ['green', 'yellow', 'red', 'red'] as const;
  return Array.from({ length: count }, (_, i) => {
    const [categoryId, kind, image] = kindsOfThing[i % kindsOfThing.length]!;
    const verdict = verdicts[i % verdicts.length]!;
    const price = verdict === 'green' ? 25 + (i % 40) : verdict === 'yellow' ? 18 + (i % 5) : 3 + (i % 10);
    const item = priced(`many-${i}`, -i, image, `${kind} Nr. ${i + 1}`, 'Fundus', verdict, price + 1, price * 2);
    const group = Math.floor(i / 9);
    return {
      ...categorised(item, [i % 17 === 0 ? undefined : categoryId, kind]),
      focus: { label: kind, position: { de: 'im Regal', en: 'on the shelf' }, pieces: 1, fromPhoto: `IMG_regal_${group + 1}.jpg`, groupId: `many-shelf-${group}`, ofTotal: 9 },
    };
  });
}
