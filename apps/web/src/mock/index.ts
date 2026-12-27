/** Dev only (VITE_MOCK=1): an in-memory stand-in for the server with one item per state. */
import { DEFAULT_SETTINGS, type Comparable, type Item, type ItemEvent, type ItemPatch, type ProviderInfo, type Settings, type SourceInfo } from '@gc/shared';
import { transport, type EventStream } from '../api';
import { sampleItems } from './samples';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const providers: ProviderInfo[] = [
  { id: 'claude-cli', available: true, supportsVision: true, defaultModel: 'sonnet' },
  { id: 'codex-cli', available: true, supportsVision: true },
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

export function installMock(): void {
  let items: Item[] = sampleItems();
  let settings: Settings = structuredClone(DEFAULT_SETTINGS);
  const language = new URLSearchParams(location.search).get('lang');
  if (language === 'en' || language === 'de') settings.language = language;
  const streams = new Set<EventStream>();
  const emit = (event: ItemEvent) => {
    for (const s of streams) s.onmessage?.(new MessageEvent('message', { data: JSON.stringify(event) }));
  };
  const store = (item: Item) => {
    const next = { ...item, updatedAt: new Date().toISOString() };
    items = items.some((i) => i.id === next.id) ? items.map((i) => (i.id === next.id ? next : i)) : [next, ...items];
    emit({ type: 'item', item: next });
    return next;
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
    if (path === '/api/items' && method === 'POST') {
      const files = (init!.body as FormData).getAll('images') as File[];
      return json(
        files.map((file, n) => {
          const image = URL.createObjectURL(file);
          const now = new Date().toISOString();
          return store({ id: `new-${Date.now()}-${n}`, batchId: 'mock', createdAt: now, updatedAt: now, status: 'queued', originalName: file.name, imageUrl: image, thumbUrl: image, sources: [], manual: [] });
        }),
      );
    }
    if (path === '/api/items') return json(items);
    const [, id, action] = path.match(/^\/api\/items\/([^/]+)(\/retry)?$/) ?? [];
    const item = items.find((i) => i.id === id);
    if (!item) return json({ error: { code: 'not-found', message: 'Item not found' } }, 404);
    if (method === 'DELETE') {
      items = items.filter((i) => i !== item);
      emit({ type: 'deleted', id: item.id });
      return new Response(null, { status: 204 });
    }
    if (action) return json(store({ ...item, status: 'queued', error: undefined, valuation: undefined }));
    if (method === 'PATCH') {
      const patch = body as ItemPatch;
      const toggle = (c: Comparable): Comparable => {
        const override = patch.comparableOverrides?.find((o) => o.url === c.url);
        return override ? { ...c, relevant: override.relevant, excludedReason: override.relevant ? undefined : 'other' } : c;
      };
      return json(
        store({
          ...item,
          identification: item.identification && { ...item.identification, ...patch.identification },
          manual: patch.manual ?? item.manual,
          sources: item.sources.map((s) => ({ ...s, comparables: s.comparables.map(toggle) })),
        }),
      );
    }
    return json(item);
  };
}
