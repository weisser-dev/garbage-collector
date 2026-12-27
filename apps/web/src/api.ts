import type {
  ApiError,
  EnhanceRequest,
  Item,
  ItemPatch,
  ListingRequest,
  MergeRequest,
  ProviderInfo,
  Settings,
  SourceInfo,
  SplitRequest,
} from '@gc/shared';

export interface EventStream {
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  readyState: number;
  close(): void;
}

/** Swappable so the dev mock (VITE_MOCK=1) can stand in for the server. */
export const transport = {
  fetch: (input: string, init?: RequestInit): Promise<Response> => fetch(input, init),
  events: (url: string): EventStream => new EventSource(url),
};

/** The server answered with an error. A network failure stays a TypeError. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

export async function readError(response: Response): Promise<HttpError> {
  try {
    const body = (await response.json()) as ApiError;
    return new HttpError(response.status, body.error.message, body.error.code);
  } catch {
    return new HttpError(response.status, `HTTP ${response.status}`);
  }
}

async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const response = await transport.fetch(path, {
    method,
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  if (!response.ok) throw await readError(response);
  return (response.status === 204 ? undefined : await response.json()) as T;
}

/** True when the failure means "no server", not "the server said no". */
export const isUnreachable = (error: unknown) => !(error instanceof HttpError) || [502, 503, 504].includes(error.status);

const item = (id: string) => `/api/items/${encodeURIComponent(id)}`;

export const api = {
  items: () => request<Item[]>('/api/items'),
  item: (id: string) => request<Item>(item(id)),
  patchItem: (id: string, patch: ItemPatch) => request<Item>(item(id), 'PATCH', patch),
  /** Can take up to two minutes. */
  findObjects: (id: string) => request<Item[]>(`${item(id)}/objects`, 'POST'),
  retryItem: (id: string) => request<Item>(`${item(id)}/retry`, 'POST'),
  deleteItem: (id: string) => request<void>(item(id), 'DELETE'),
  mergeItems: (body: MergeRequest) => request<Item>('/api/items/merge', 'POST', body),
  splitItem: (id: string, body: SplitRequest) => request<Item[]>(`${item(id)}/split`, 'POST', body),
  writeListing: (id: string, body: ListingRequest) => request<Item>(`${item(id)}/listing`, 'POST', body),
  enhancePhoto: (id: string, photoId: string, body: EnhanceRequest) =>
    request<Item>(`${item(id)}/photos/${encodeURIComponent(photoId)}/enhance`, 'POST', body),
  /** An image model draws one sales picture; can take up to five minutes. */
  createSalesImage: (id: string) => request<Item>(`${item(id)}/sales-image`, 'POST'),
  deleteSalesImage: (id: string, imageId: string) => request<Item>(`${item(id)}/sales-image/${encodeURIComponent(imageId)}`, 'DELETE'),
  /** Gives items stored by older versions a category; can take a while. */
  assignCategories: () => request<{ assigned: number }>('/api/categories/assign', 'POST'),
  settings: () => request<Settings>('/api/settings'),
  saveSettings: (settings: Partial<Settings>) => request<Settings>('/api/settings', 'PUT', settings),
  providers: () => request<ProviderInfo[]>('/api/providers'),
  sources: () => request<SourceInfo[]>('/api/sources'),
};
