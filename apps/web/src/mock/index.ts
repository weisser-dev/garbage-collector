/** Dev only (VITE_MOCK=1): an in-memory stand-in for the server with one item per state. */
import {
  DEFAULT_SETTINGS,
  type CategoryId,
  type Comparable,
  type EnhanceRequest,
  type Item,
  type ItemEvent,
  type ItemPatch,
  type MergeRequest,
  type ProcessBatchRequest,
  type ProviderInfo,
  type Settings,
  type SourceInfo,
  type SplitRequest,
  type Valuation,
} from '@gc/shared';
import { transport, type EventStream } from '../api';
import { compareSet, enhancedPicture, manyItems, objectItems, sampleItems, sampleOverview, setItems } from './samples';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const fail = (status: number, code: string, message: string) => json({ error: { code, message } }, status);

const providers: ProviderInfo[] = [
  { id: 'claude-cli', available: true, supportsVision: true, defaultModel: 'sonnet' },
  { id: 'codex-cli', available: true, supportsVision: true, supportsImageEdit: true },
  { id: 'ollama', available: false, supportsVision: true, detail: 'Ollama is not reachable at http://localhost:11434' },
  { id: 'anthropic-api', available: false, supportsVision: true, detail: 'ANTHROPIC_API_KEY is not set' },
  { id: 'openai-compatible', available: false, supportsVision: true, detail: 'OPENAI_API_KEY is not set' },
  { id: 'mock', available: true, supportsVision: true },
];
const sources: SourceInfo[] = [
  { id: 'kleinanzeigen', enabled: true, configured: true },
  { id: 'ebay', enabled: true, configured: false, detail: 'EBAY_CLIENT_ID and EBAY_CLIENT_SECRET are not set' },
  { id: 'manual', enabled: true, configured: true },
];

/** Rough imitation of the server's recomputation after answered checks. */
function revalue(item: Item): Valuation | undefined {
  const v = item.valuation;
  const checks = item.identification?.checks ?? [];
  if (!v || checks.length === 0) return v;
  const answer = (id: string) => item.checkAnswers[id] ?? checks.find((c) => c.id === id)?.seenInPhotos;
  const defective = checks.some((c) => c.ifNo === 'defective' && answer(c.id) === 'no');
  const adjustments = checks.filter((c) => c.ifNo === 'discount' && answer(c.id) === 'no').map((c) => ({ checkId: c.id, pct: c.discountPct ?? 10 }));
  const working = Math.max(1, v.minPriceEur - 1);
  const basePriceEur = defective ? Math.max(1, Math.round(working * 0.3)) : working;
  const realisticPriceEur = Math.max(1, Math.round(adjustments.reduce((p, a) => p * (1 - a.pct / 100), basePriceEur)));
  return {
    ...v,
    basis: defective ? 'defective' : 'working',
    basisEstimated: defective || undefined,
    basePriceEur,
    adjustments,
    realisticPriceEur,
    verdict: realisticPriceEur < 16 ? 'red' : realisticPriceEur > 24 ? 'green' : 'yellow',
    untestedCheckIds: checks.filter((c) => c.ifNo === 'defective' && !answer(c.id)).map((c) => c.id),
  };
}

export function installMock(): void {
  let items: Item[] = [...objectItems(sampleOverview), ...setItems(), ...sampleItems()];
  const many = Number(new URLSearchParams(location.search).get('many'));
  if (many > 0) items = [...items, ...manyItems(Math.min(many, 2000))];
  let settings: Settings = structuredClone(DEFAULT_SETTINGS);
  const language = new URLSearchParams(location.search).get('lang');
  if (language === 'en' || language === 'de') settings.language = language;
  const streams = new Set<EventStream>();
  let counter = 0;
  const emit = (event: ItemEvent) => {
    for (const s of streams) s.onmessage?.(new MessageEvent('message', { data: JSON.stringify(event) }));
  };
  const store = (item: Item) => {
    const cover = item.photos[0]!;
    const next = { ...item, imageUrl: cover.imageUrl, thumbUrl: cover.thumbUrl, originalName: cover.originalName, updatedAt: new Date().toISOString() };
    items = items.some((i) => i.id === next.id) ? items.map((i) => (i.id === next.id ? next : i)) : [next, ...items];
    emit({ type: 'item', item: next });
    return next;
  };
  const remove = (id: string) => {
    items = items.filter((i) => i.id !== id);
    emit({ type: 'deleted', id });
  };
  const queued = (item: Item) => store({ ...item, status: 'queued', error: undefined, valuation: undefined, listing: undefined });
  const merge = (list: Item[]) => {
    const [first, ...rest] = list;
    for (const item of rest) remove(item.id);
    return queued({ ...first!, photos: list.flatMap((i) => i.photos) });
  };

  /** Pretend the photo shows several things, unless its name says "single" (or it is the sample mug). */
  const findObjects = (item: Item): Item[] => {
    if (item.id === 'red' || item.originalName.includes('single')) return [queued(item)];
    remove(item.id);
    return objectItems({
      groupId: `group-${++counter}`,
      batchId: item.batchId,
      createdAt: item.createdAt,
      image: item.photos[0]!.imageUrl,
      fromPhoto: item.originalName,
    }).map(store);
  };
  const lookForObjects = (list: Item[]) => {
    for (const item of list) {
      store({ ...item, status: 'grouping' });
      setTimeout(() => {
        const current = items.find((i) => i.id === item.id);
        if (current) findObjects(current);
      }, 3000);
    }
  };

  transport.events = () => {
    const stream: EventStream = { onopen: null, onmessage: null, onerror: null, readyState: 1, close: () => void streams.delete(stream) };
    streams.add(stream);
    setTimeout(() => stream.onopen?.(new Event('open')), 0);
    return stream;
  };

  transport.fetch = async (url, init) => {
    const method = init?.method ?? 'GET';
    const path = url.split('?')[0]!;
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    if (path === '/api/settings') {
      if (method === 'PUT') settings = { ...settings, ...(body as Partial<Settings>) };
      return json(settings);
    }
    if (path === '/api/providers') return json(providers);
    if (path === '/api/sources') return json(sources);
    if (path === '/api/categories/assign' && method === 'POST') {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const open = items.filter((i) => i.identification && !i.identification.categoryId);
      // The server asks a model; a word is enough here.
      const guess = (kind: string): CategoryId => (/gamepad|radio/i.test(kind) ? 'electronics' : /roman|buch/i.test(kind) ? 'books' : 'other');
      for (const item of open) store({ ...item, identification: { ...item.identification!, categoryId: guess(item.identification!.category) } });
      return json({ assigned: open.length });
    }

    const batch = path.match(/^\/api\/batches\/([^/]+)\/process$/)?.[1];
    if (batch) {
      const { grouping, findObjects: find = true } = body as ProcessBatchRequest;
      const single = (list: Item[]) => (find ? lookForObjects(list) : list.forEach(queued));
      const waiting = items.filter((i) => i.batchId === decodeURIComponent(batch) && i.status === 'waiting');
      if (grouping === 'together' && waiting.length) merge(waiting);
      else if (grouping === 'auto' && waiting.length > 1) {
        for (const item of waiting) store({ ...item, status: 'grouping' });
        setTimeout(() => {
          // Pretend the first two photos show the same thing.
          const sorting = items.filter((i) => waiting.some((w) => w.id === i.id));
          merge(sorting.slice(0, 2));
          single(sorting.slice(2));
        }, 4000);
      } else single(waiting);
      return json(items.filter((i) => i.batchId === decodeURIComponent(batch)));
    }

    if (path === '/api/items' && method === 'POST') {
      const form = init!.body as FormData;
      const files = form.getAll('images') as File[];
      const batchId = (form.get('batchId') as string | null) ?? 'mock';
      return json(
        files.map((file) => {
          const image = URL.createObjectURL(file);
          const now = new Date().toISOString();
          const id = `new-${++counter}`;
          return store({
            id,
            batchId,
            createdAt: now,
            updatedAt: now,
            status: form.get('hold') ? 'waiting' : 'queued',
            originalName: file.name,
            imageUrl: image,
            thumbUrl: image,
            photos: [{ id: `${id}-1`, originalName: file.name, imageUrl: image, thumbUrl: image }],
            checkAnswers: {},
            sources: [],
            manual: [],
          });
        }),
      );
    }
    if (path === '/api/items') return json(items);
    if (path === '/api/items/merge') {
      const list = (body as MergeRequest).ids.map((id) => items.find((i) => i.id === id)).filter((i): i is Item => !!i);
      return list.length < 2 ? fail(400, 'invalid', 'Pick at least two items') : json(merge(list));
    }

    const [, id, action, imageId, photoId] = path.match(/^\/api\/items\/([^/]+)(?:\/(retry|split|objects|listing|sales-image(?:\/([^/]+))?|photos\/([^/]+)\/enhance))?$/) ?? [];
    const item = items.find((i) => i.id === id);
    if (!item) return fail(404, 'not-found', 'Item not found');
    if (action?.startsWith('sales-image')) {
      if (method === 'DELETE') return json(store({ ...item, salesImages: item.salesImages?.filter((s) => s.id !== imageId) }));
      if ((item.salesImages?.length ?? 0) >= 6) return fail(409, 'sales_image_limit', 'At most 6 generated pictures per item. Delete one first.');
      await new Promise((resolve) => setTimeout(resolve, 3000));
      // The item may have changed while the picture was drawn.
      const current = items.find((i) => i.id === item.id);
      if (!current) return fail(404, 'not-found', 'Item not found');
      const image = { id: `sales-${++counter}`, imageUrl: enhancedPicture, thumbUrl: enhancedPicture, generatedBy: { provider: 'codex-cli' as const }, createdAt: new Date().toISOString() };
      return json(store({ ...current, salesImages: [...(current.salesImages ?? []), image] }));
    }
    if (method === 'DELETE') {
      remove(item.id);
      return new Response(null, { status: 204 });
    }
    if (action === 'retry') return json(queued(item));
    if (action === 'objects') {
      if (item.photos.length > 1) return fail(409, 'conflict', 'The item has several photos');
      await new Promise((resolve) => setTimeout(resolve, 2500));
      // Unchanged when only one object is found.
      return json(item.id === 'red' || item.originalName.includes('single') ? [item] : findObjects(item));
    }
    if (action === 'split') {
      const { photoIds } = body as SplitRequest;
      const moved = item.photos.filter((p) => photoIds.includes(p.id));
      const kept = item.photos.filter((p) => !photoIds.includes(p.id));
      if (!kept.length) return fail(400, 'invalid', 'One photo must stay');
      const other = queued({ ...item, id: `split-${++counter}`, photos: moved, identification: undefined, groupingNote: undefined });
      return json([queued({ ...item, photos: kept, groupingNote: undefined }), other]);
    }
    if (action === 'listing') {
      await new Promise((resolve) => setTimeout(resolve, 1200));
      const ident = item.identification!;
      return json(
        store({
          ...item,
          listing: {
            title: `${ident.brand ?? ''} ${ident.name} gebraucht`.trim(),
            description: `Verkaufe ${ident.name} aus einem Nachlass.\n\nZustand: ${ident.conditionNotes.de}\n\nPrivatverkauf, keine Garantie oder Rücknahme.`,
            priceEur: item.valuation?.realisticPriceEur ?? 10,
            edited: false,
            generatedBy: { provider: 'claude-cli', model: 'sonnet' },
            createdAt: new Date().toISOString(),
          },
        }),
      );
    }
    if (photoId) {
      const { method: how } = body as EnhanceRequest;
      return json(store({ ...item, photos: item.photos.map((p) => (p.id === photoId ? { ...p, enhancedUrl: enhancedPicture, enhancedBy: how } : p)) }));
    }
    if (method === 'PATCH') {
      const patch = body as ItemPatch;
      const toggle = (c: Comparable): Comparable => {
        const override = patch.comparableOverrides?.find((o) => o.url === c.url);
        return override ? { ...c, relevant: override.relevant, excludedReason: override.relevant ? undefined : 'other' } : c;
      };
      const next: Item = {
        ...item,
        identification: item.identification && { ...item.identification, ...patch.identification },
        manual: patch.manual ?? item.manual,
        checkAnswers: { ...item.checkAnswers, ...patch.checkAnswers },
        listing: item.listing && patch.listing ? { ...item.listing, ...patch.listing, edited: true } : item.listing,
        photos: patch.photoOrder ? patch.photoOrder.map((pid) => item.photos.find((p) => p.id === pid)!) : item.photos,
        sources: item.sources.map((s) => ({ ...s, comparables: s.comparables.map(toggle) })),
        pieceSources: item.pieceSources?.map((s) => ({ ...s, comparables: s.comparables.map(toggle) })),
      };
      const valuation = patch.checkAnswers ? revalue(next) : next.valuation;
      const ident = next.identification;
      const setComparison =
        valuation && ident?.kind === 'set' && next.pieceSources ? compareSet(valuation.realisticPriceEur, ident.pieces ?? 1, next.pieceSources) : undefined;
      return json(store({ ...next, valuation: valuation && { ...valuation, setComparison } }));
    }
    return json(item);
  };
}
