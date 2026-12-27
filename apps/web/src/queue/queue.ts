import { readError, HttpError } from '../api';
import type { Item } from '@gc/shared';

export interface QueuedPhoto {
  id: string;
  batchId: string;
  name: string;
  blob: Blob;
  addedAt: number;
}

export type QueueState = 'pending' | 'uploading' | 'waiting' | 'failed';

export interface QueueEntry extends QueuedPhoto {
  state: QueueState;
  error?: string;
}

export interface QueueStore {
  all(): Promise<QueuedPhoto[]>;
  put(photo: QueuedPhoto): Promise<void>;
  delete(id: string): Promise<void>;
}

export function memoryStore(): QueueStore {
  const map = new Map<string, QueuedPhoto>();
  return {
    all: async () => [...map.values()],
    put: async (photo) => void map.set(photo.id, photo),
    delete: async (id) => void map.delete(id),
  };
}

export interface QueueSnapshot {
  entries: QueueEntry[];
  /** Photos uploaded and photos added since the queue was last empty. */
  sent: number;
  total: number;
  /** False when at least one photo could not be saved on the device. */
  persisted: boolean;
}

export interface QueueOptions {
  store: QueueStore;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  chunkSize?: number;
  onUploaded?: (items: Item[]) => void;
  isOnline?: () => boolean;
}

export const newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

/**
 * Every photo is stored on the device first and removed only after the server has
 * accepted it, so nothing is lost when the connection or the tab goes away.
 */
export class UploadQueue {
  private entries: QueueEntry[] = [];
  private sent = 0;
  private total = 0;
  private persisted = true;
  private running: Promise<void> | null = null;
  private listeners = new Set<() => void>();
  private snapshot: QueueSnapshot = { entries: [], sent: 0, total: 0, persisted: true };
  private loaded: Promise<void> | null = null;
  private readonly batchId = newId();

  constructor(private readonly options: QueueOptions) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  getSnapshot = () => this.snapshot;

  /** Restore what an earlier visit left behind. */
  load(): Promise<void> {
    this.loaded ??= (async () => {
      let photos: QueuedPhoto[] = [];
      try {
        photos = await this.options.store.all();
      } catch {
        this.persisted = false;
      }
      const known = new Set(this.entries.map((e) => e.id));
      const restored = photos.filter((p) => !known.has(p.id)).sort((a, b) => a.addedAt - b.addedAt);
      this.entries = [...restored.map((p): QueueEntry => ({ ...p, state: 'pending' })), ...this.entries];
      this.total += restored.length;
      this.emit();
    })();
    return this.loaded;
  }

  async add(files: { name: string; blob: Blob }[]): Promise<void> {
    await this.load();
    if (this.entries.length === 0) {
      this.sent = 0;
      this.total = 0;
    }
    for (const file of files) {
      const photo: QueuedPhoto = { id: newId(), batchId: this.batchId, name: file.name, blob: file.blob, addedAt: Date.now() };
      try {
        await this.options.store.put(photo);
      } catch {
        this.persisted = false;
      }
      this.entries.push({ ...photo, state: 'pending' });
      this.total += 1;
      this.emit();
    }
  }

  async remove(id: string): Promise<void> {
    const entry = this.entries.find((e) => e.id === id);
    if (!entry || entry.state === 'uploading') return;
    this.entries = this.entries.filter((e) => e.id !== id);
    this.total -= 1;
    this.emit();
    await this.options.store.delete(id).catch(() => undefined);
  }

  /** Put failed or waiting photos back in line and send. */
  retry(id?: string): Promise<void> {
    for (const e of this.entries) {
      if ((id === undefined || e.id === id) && (e.state === 'failed' || e.state === 'waiting')) {
        this.update(e, 'pending');
      }
    }
    this.emit();
    return this.flush();
  }

  /** Called when the connection is back: send what was waiting, leave rejected photos alone. */
  resume(): Promise<void> {
    for (const e of this.entries) if (e.state === 'waiting') this.update(e, 'pending');
    this.emit();
    return this.flush();
  }

  flush(): Promise<void> {
    this.running ??= this.run().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async run(): Promise<void> {
    await this.load();
    const size = this.options.chunkSize ?? 3;
    for (;;) {
      const next = this.entries.filter((e) => e.state === 'pending');
      if (next.length === 0) return;
      if (this.options.isOnline?.() === false) return this.park(next);
      const chunk = next.filter((e) => e.batchId === next[0]!.batchId).slice(0, size);
      if (!(await this.send(chunk))) return this.park(this.entries.filter((e) => e.state === 'pending'));
    }
  }

  private park(entries: QueueEntry[]): void {
    for (const e of entries) this.update(e, 'waiting');
    this.emit();
  }

  /** Returns false when the server cannot be reached, so sending should pause. */
  private async send(chunk: QueueEntry[]): Promise<boolean> {
    for (const e of chunk) this.update(e, 'uploading');
    this.emit();
    const form = new FormData();
    form.append('batchId', chunk[0]!.batchId);
    for (const e of chunk) form.append('images', e.blob, e.name);

    try {
      const response = await this.options.fetch('/api/items', { method: 'POST', body: form });
      if (!response.ok) throw await readError(response);
      const items = (await response.json()) as Item[];
      const ids = new Set(chunk.map((e) => e.id));
      this.entries = this.entries.filter((e) => !ids.has(e.id));
      this.sent += chunk.length;
      this.emit();
      for (const id of ids) await this.options.store.delete(id).catch(() => undefined);
      this.options.onUploaded?.(items);
      return true;
    } catch (error) {
      // Rejected by the server: one bad file must not take its neighbours down.
      if (error instanceof HttpError && error.status >= 400 && error.status < 500) {
        if (chunk.length > 1) {
          for (const e of chunk) if (!(await this.send([e]))) return false;
          return true;
        }
        this.update(chunk[0]!, 'failed', error.message);
        this.emit();
        return true;
      }
      // No answer at all, or a server error: these are retried automatically.
      for (const e of chunk) this.update(e, 'waiting', error instanceof HttpError ? error.message : undefined);
      this.emit();
      return false;
    }
  }

  private update(entry: QueueEntry, state: QueueState, error?: string): void {
    entry.state = state;
    entry.error = error;
  }

  private emit(): void {
    this.snapshot = {
      entries: this.entries.map((e) => ({ ...e })),
      sent: this.sent,
      total: this.total,
      persisted: this.persisted,
    };
    for (const listener of this.listeners) listener();
  }
}
