import { readError, HttpError } from '../api';
import type { Item, ProcessBatchRequest } from '@gc/shared';

export type Grouping = ProcessBatchRequest['grouping'];

export interface QueuedPhoto {
  id: string;
  batchId: string;
  name: string;
  blob: Blob;
  addedAt: number;
}

/** A batch this device still has work to do for. Removed once the server was told to process it. */
export interface BatchRecord {
  id: string;
  grouping: Grouping;
  /** Look for several objects in single photos. Missing in records stored by an older version: on. */
  findObjects?: boolean;
  /** false while the user is still collecting photos. */
  sealed: boolean;
  uploaded: number;
}

export type QueueState = 'draft' | 'pending' | 'uploading' | 'waiting' | 'failed';

export interface QueueEntry extends QueuedPhoto {
  state: QueueState;
  error?: string;
}

export interface QueueStore {
  all(): Promise<QueuedPhoto[]>;
  put(photo: QueuedPhoto): Promise<void>;
  delete(id: string): Promise<void>;
  batches(): Promise<BatchRecord[]>;
  putBatch(batch: BatchRecord): Promise<void>;
  deleteBatch(id: string): Promise<void>;
}

export function memoryStore(): QueueStore {
  const photos = new Map<string, QueuedPhoto>();
  const batches = new Map<string, BatchRecord>();
  return {
    all: async () => [...photos.values()],
    put: async (photo) => void photos.set(photo.id, photo),
    delete: async (id) => void photos.delete(id),
    batches: async () => [...batches.values()].map((b) => ({ ...b })),
    putBatch: async (batch) => void batches.set(batch.id, { ...batch }),
    deleteBatch: async (id) => void batches.delete(id),
  };
}

export interface QueueSnapshot {
  /** Photos collected but not sent yet. */
  drafts: QueueEntry[];
  grouping: Grouping;
  findObjects: boolean;
  /** Photos on their way to the server. */
  entries: QueueEntry[];
  /** Photos uploaded and photos sent since the queue was last empty. */
  sent: number;
  total: number;
  /** False when at least one photo could not be saved on the device. */
  persisted: boolean;
  /** Batches that still have to be started. */
  openBatches: string[];
}

export interface QueueOptions {
  store: QueueStore;
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  chunkSize?: number;
  onUploaded?: (items: Item[]) => void;
  onProcessed?: (items: Item[]) => void;
  isOnline?: () => boolean;
}

export const newId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

const emptySnapshot: QueueSnapshot = { drafts: [], grouping: 'auto', findObjects: true, entries: [], sent: 0, total: 0, persisted: true, openBatches: [] };

/** "All photos show one thing" rules the search out, even when a lone photo is then sent as "separate". */
const findsObjects = (chosen: Grouping, batch: BatchRecord | undefined) => chosen !== 'together' && (batch?.findObjects ?? true);

/**
 * Every photo is stored on the device first and removed only after the server has
 * accepted it. Photos are uploaded on hold; the batch is started (grouping and
 * appraisal) only when all of its photos are there, also after a restart.
 */
export class UploadQueue {
  private entries: QueueEntry[] = [];
  private batches = new Map<string, BatchRecord>();
  private grouping: Grouping = 'auto';
  private findObjects = true;
  private sent = 0;
  private total = 0;
  private persisted = true;
  private running: Promise<void> | null = null;
  private listeners = new Set<() => void>();
  private snapshot: QueueSnapshot = emptySnapshot;
  private loaded: Promise<void> | null = null;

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
        for (const batch of await this.options.store.batches()) this.batches.set(batch.id, batch);
      } catch {
        this.persisted = false;
      }
      for (const photo of photos.sort((a, b) => a.addedAt - b.addedAt)) {
        let batch = this.batches.get(photo.batchId);
        if (!batch) {
          // Stored by an older version of the app, which sent every photo on its own.
          batch = { id: photo.batchId, grouping: 'separate', sealed: true, uploaded: 0 };
          await this.saveBatch(batch);
        }
        this.entries.push({ ...photo, state: batch.sealed ? 'pending' : 'draft' });
        if (batch.sealed) this.total += 1;
      }
      this.grouping = this.draftBatch()?.grouping ?? 'auto';
      this.findObjects = this.draftBatch()?.findObjects ?? true;
      this.emit();
    })();
    return this.loaded;
  }

  /** Collect photos. Nothing is sent before send(). */
  async add(files: { name: string; blob: Blob }[]): Promise<void> {
    await this.load();
    let batch = this.draftBatch();
    if (!batch) {
      batch = { id: newId(), grouping: this.grouping, findObjects: this.findObjects, sealed: false, uploaded: 0 };
      await this.saveBatch(batch);
    }
    for (const file of files) {
      const photo: QueuedPhoto = { id: newId(), batchId: batch.id, name: file.name, blob: file.blob, addedAt: Date.now() };
      try {
        await this.options.store.put(photo);
      } catch {
        this.persisted = false;
      }
      this.entries.push({ ...photo, state: 'draft' });
      this.emit();
    }
  }

  async setGrouping(grouping: Grouping): Promise<void> {
    this.grouping = grouping;
    const batch = this.draftBatch();
    this.emit();
    if (batch) await this.saveBatch({ ...batch, grouping });
  }

  async setFindObjects(findObjects: boolean): Promise<void> {
    this.findObjects = findObjects;
    const batch = this.draftBatch();
    this.emit();
    if (batch) await this.saveBatch({ ...batch, findObjects });
  }

  /** Send the collected photos. */
  async send(): Promise<void> {
    await this.load();
    const batch = this.draftBatch();
    if (!batch) return;
    if (!this.entries.some((e) => e.state !== 'draft')) {
      this.sent = 0;
      this.total = 0;
    }
    await this.saveBatch({ ...batch, sealed: true });
    for (const e of this.entries) {
      if (e.state === 'draft') {
        this.update(e, 'pending');
        this.total += 1;
      }
    }
    this.grouping = 'auto';
    this.findObjects = true;
    this.emit();
    await this.flush();
  }

  async remove(id: string): Promise<void> {
    const entry = this.entries.find((e) => e.id === id);
    if (!entry || entry.state === 'uploading') return;
    this.entries = this.entries.filter((e) => e.id !== id);
    if (entry.state !== 'draft') this.total -= 1;
    this.emit();
    await this.options.store.delete(id).catch(() => undefined);
    const batch = this.batches.get(entry.batchId);
    if (batch && !batch.sealed && !this.draftBatch(true)) await this.dropBatch(batch.id);
    // Removing the last stuck photo may make its batch ready.
    else await this.flush();
  }

  /** Put failed or waiting photos back in line and send. */
  retry(id?: string): Promise<void> {
    for (const e of this.entries) {
      if ((id === undefined || e.id === id) && (e.state === 'failed' || e.state === 'waiting')) this.update(e, 'pending');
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

  /** Start a batch by hand (items stuck in "waiting"). Throws when the server says no. */
  async startBatch(batchId: string, fallback: Grouping): Promise<void> {
    await this.load();
    if (this.entries.some((e) => e.batchId === batchId)) return this.retry();
    const batch = this.batches.get(batchId);
    const grouping = batch?.grouping ?? fallback;
    await this.process(batchId, grouping, findsObjects(grouping, batch));
    await this.dropBatch(batchId);
  }

  private draftBatch(withPhotos = false): BatchRecord | undefined {
    for (const batch of this.batches.values()) {
      if (!batch.sealed && (!withPhotos || this.entries.some((e) => e.batchId === batch.id))) return batch;
    }
    return undefined;
  }

  private async saveBatch(batch: BatchRecord): Promise<void> {
    this.batches.set(batch.id, batch);
    try {
      await this.options.store.putBatch(batch);
    } catch {
      this.persisted = false;
    }
  }

  private async dropBatch(id: string): Promise<void> {
    this.batches.delete(id);
    this.emit();
    await this.options.store.deleteBatch(id).catch(() => undefined);
  }

  private async run(): Promise<void> {
    await this.load();
    const size = this.options.chunkSize ?? 3;
    const online = () => this.options.isOnline?.() !== false;
    for (;;) {
      const next = this.entries.filter((e) => e.state === 'pending');
      if (next.length > 0) {
        if (!online()) return this.park(next);
        const chunk = next.filter((e) => e.batchId === next[0]!.batchId).slice(0, size);
        if (!(await this.upload(chunk))) return this.park(this.entries.filter((e) => e.state === 'pending'));
        continue;
      }
      const ready = [...this.batches.values()].find((b) => b.sealed && !this.entries.some((e) => e.batchId === b.id));
      if (!ready || !online()) return;
      if (ready.uploaded > 0) {
        try {
          // One photo needs no sorting, so no model is asked for it.
          await this.process(ready.id, ready.uploaded === 1 ? 'separate' : ready.grouping, findsObjects(ready.grouping, ready));
        } catch (error) {
          // Try again later unless the server refused; then the items offer a manual start.
          if (!(error instanceof HttpError && error.status >= 400 && error.status < 500)) return;
        }
      }
      await this.dropBatch(ready.id);
    }
  }

  private async process(batchId: string, grouping: Grouping, findObjects: boolean): Promise<void> {
    const response = await this.options.fetch(`/api/batches/${encodeURIComponent(batchId)}/process`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ grouping, findObjects } satisfies ProcessBatchRequest),
    });
    if (!response.ok) throw await readError(response);
    this.options.onProcessed?.((await response.json()) as Item[]);
  }

  private park(entries: QueueEntry[]): void {
    for (const e of entries) this.update(e, 'waiting');
    this.emit();
  }

  /** Upload one chunk. Returns false when the server cannot be reached, so sending should pause. */
  private async upload(chunk: QueueEntry[]): Promise<boolean> {
    for (const e of chunk) this.update(e, 'uploading');
    this.emit();
    const batchId = chunk[0]!.batchId;
    // Fields have to come before the files.
    const form = new FormData();
    form.append('batchId', batchId);
    form.append('hold', '1');
    for (const e of chunk) form.append('images', e.blob, e.name);

    try {
      const response = await this.options.fetch('/api/items', { method: 'POST', body: form });
      if (!response.ok) throw await readError(response);
      const items = (await response.json()) as Item[];
      const ids = new Set(chunk.map((e) => e.id));
      const batch = this.batches.get(batchId);
      // Count first: a restart between these writes must not lose the batch.
      if (batch) await this.saveBatch({ ...batch, uploaded: batch.uploaded + chunk.length });
      for (const id of ids) await this.options.store.delete(id).catch(() => undefined);
      this.entries = this.entries.filter((e) => !ids.has(e.id));
      this.sent += chunk.length;
      this.emit();
      this.options.onUploaded?.(items);
      return true;
    } catch (error) {
      // Rejected by the server: one bad file must not take its neighbours down.
      if (error instanceof HttpError && error.status >= 400 && error.status < 500) {
        if (chunk.length > 1) {
          for (const e of chunk) if (!(await this.upload([e]))) return false;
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
    const copies = this.entries.map((e) => ({ ...e }));
    this.snapshot = {
      drafts: copies.filter((e) => e.state === 'draft'),
      grouping: this.grouping,
      findObjects: this.findObjects,
      entries: copies.filter((e) => e.state !== 'draft'),
      sent: this.sent,
      total: this.total,
      persisted: this.persisted,
      openBatches: [...this.batches.values()].filter((b) => b.sealed).map((b) => b.id),
    };
    for (const listener of this.listeners) listener();
  }
}
