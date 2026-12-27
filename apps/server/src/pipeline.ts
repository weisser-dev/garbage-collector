import { randomUUID } from 'node:crypto';
import type {
  Comparable, Identification, Item, ItemEvent, ItemPatch, ItemStatus, Photo, ProcessBatchRequest, Settings,
} from '@gc/shared';
import type { ItemRecord, Store } from './db.js';
import { AppError, errorMessage } from './errors.js';
import { groupInChunks, type UnitGroup } from './grouping.js';
import { acceptEdited, enhanceBasic, type ImageStore, MAX_MODEL_PHOTOS } from './images.js';
import { finishListing } from './listing.js';
import type { Providers } from './providers/index.js';
import type { SettingsStore } from './settings.js';
import type { PriceSource } from './sources/types.js';
import { evaluate } from './valuation.js';

/** Runs jobs in order with a fixed number of slots. */
class Pool {
  private active = 0;
  private readonly waiting: (() => Promise<void>)[] = [];

  constructor(private readonly size: number) {}

  add(job: () => Promise<void>): void {
    this.waiting.push(job);
    this.next();
  }

  clear(): void {
    this.waiting.length = 0;
  }

  private next(): void {
    while (this.active < this.size) {
      const job = this.waiting.shift();
      if (!job) return;
      this.active++;
      void job().finally(() => {
        this.active--;
        this.next();
      });
    }
  }
}

interface Deps {
  store: Store;
  settings: SettingsStore;
  images: ImageStore;
  providers: Pick<Providers, 'identify' | 'judgeRelevance' | 'group' | 'writeListing' | 'editImage'>;
  sources: PriceSource[];
  concurrency: number;
  emit: (event: ItemEvent) => void;
  log?: (message: string, err: unknown) => void;
}

/**
 * waiting -> (grouping ->) queued -> identifying -> pricing -> done | error
 *
 * The status in SQLite is the queue: on start, every unfinished item is put back into the step it was in, and
 * batches that were being grouped are grouped again. "waiting" items stay until their batch is processed.
 * Each run of an item owns an AbortController. Deleting, retrying, merging or correcting an item aborts the old run,
 * and a run that is no longer the current one never writes.
 */
export class Pipeline {
  private readonly runs = new Map<string, AbortController>();
  private readonly identifyPool: Pool;
  private readonly pricingPool: Pool;
  /** Aborted on shutdown. Used directly by grouping and by requests a client waits for (listing, clean-up). */
  private readonly stopSignal = new AbortController();
  /** One listing or clean-up per key at a time; a second request gets the result of the first. */
  private readonly pending = new Map<string, Promise<Item>>();

  constructor(private readonly deps: Deps) {
    this.identifyPool = new Pool(deps.concurrency);
    // Separate slots, so that waiting for the crawl delay does not hold up identification.
    this.pricingPool = new Pool(deps.concurrency);
  }

  resume(): void {
    for (const { item } of this.deps.store.listByStatus(['queued', 'identifying', 'pricing'])) {
      this.start(item.id, item.status === 'pricing' && item.identification ? 'pricing' : 'identify');
    }
    const batches = new Set(this.deps.store.listByStatus(['grouping']).map((r) => r.item.batchId));
    for (const batchId of batches) this.startGrouping(this.batchItems(batchId, 'grouping'));
  }

  stop(): void {
    this.stopSignal.abort();
    this.identifyPool.clear();
    this.pricingPool.clear();
    for (const run of this.runs.values()) run.abort();
    this.runs.clear();
  }

  // --- Items and batches ---------------------------------------------------------------------------------------

  /** One item per photo. With hold they wait for processBatch(). */
  add(photos: Photo[], batchId: string, hold: boolean): Item[] {
    const now = new Date().toISOString();
    const items = photos.map(
      (photo): Item => ({
        id: randomUUID(),
        batchId,
        createdAt: now,
        updatedAt: now,
        status: hold ? 'waiting' : 'queued',
        ...cover([photo]),
        checkAnswers: {},
        sources: [],
        manual: [],
      }),
    );
    this.deps.store.insert(items.map((item) => ({ item, aiExcluded: {}, overrides: {} })));
    for (const item of items) {
      this.deps.emit({ type: 'item', item });
      if (!hold) this.start(item.id, 'identify');
    }
    return items;
  }

  /** Harmless to repeat: only items that are still waiting are touched. */
  processBatch(batchId: string, grouping: ProcessBatchRequest['grouping']): Item[] {
    const waiting = this.batchItems(batchId, 'waiting');
    if (grouping === 'auto' && waiting.length > 1) {
      for (const id of waiting) this.setStatus(id, 'grouping');
      this.startGrouping(waiting);
    } else {
      this.applyGroups(grouping === 'together' ? [{ ids: waiting }] : waiting.map((id) => ({ ids: [id] })));
    }
    return this.deps.store.list(batchId).map((r) => r.item);
  }

  /** The first item survives, gets all photos in the given order and starts again. */
  merge(ids: string[]): Item {
    const records = [...new Set(ids)].map((id) => this.editable(id));
    if (records.length < 2) throw new AppError('invalid_merge', 'Name at least two different items');
    // Items that are still held stay held; processing starts with their batch.
    const waiting = records.every((r) => r.item.status === 'waiting');
    return this.mergeRecords(records, waiting ? 'waiting' : 'queued');
  }

  /** Moves photos to one new item. Both start again, unless the item was still waiting. */
  split(id: string, photoIds: string[]): Item[] {
    const { item } = this.editable(id);
    const chosen = new Set(photoIds);
    const moved = item.photos.filter((p) => chosen.has(p.id));
    if (chosen.size === 0 || moved.length !== chosen.size) throw new AppError('invalid_split', 'Unknown photo id');
    if (moved.length === item.photos.length) throw new AppError('invalid_split', 'At least one photo must stay');

    this.cancel(id);
    const status = item.status === 'waiting' ? 'waiting' : 'queued';
    const created: Item = {
      id: randomUUID(),
      batchId: item.batchId,
      createdAt: item.createdAt, // stays next to the original in the list
      updatedAt: new Date().toISOString(),
      status,
      ...cover(moved),
      checkAnswers: {},
      sources: [],
      manual: [],
    };
    const original = this.deps.store.transaction(() => {
      this.deps.store.insert([{ item: created, aiExcluded: {}, overrides: {} }]);
      return this.change(id, (r) => {
        Object.assign(r.item, cover(item.photos.filter((p) => !chosen.has(p.id))));
        reset(r, status);
      });
    }).item;
    const items = [original, created];
    for (const i of items) {
      this.deps.emit({ type: 'item', item: i });
      if (status === 'queued') this.start(i.id, 'identify');
    }
    return items;
  }

  retry(id: string): Item {
    this.editable(id);
    this.cancel(id);
    const record = this.write(id, (r) => reset(r, 'queued'));
    this.start(id, 'identify');
    return record.item;
  }

  async delete(id: string): Promise<void> {
    this.cancel(id);
    const record = this.deps.store.get(id);
    if (!record) throw notFound();
    this.deps.store.delete(id);
    this.deps.emit({ type: 'deleted', id });
    await this.deps.images.remove(record.item.photos);
  }

  patch(id: string, patch: ItemPatch): Item {
    const current = this.editable(id);
    const correction = patch.identification;
    // New search terms, or a manual identification where there is none yet, start a new price lookup.
    const lookup = correction !== undefined && (correction.searchQueries !== undefined || !current.item.identification);
    const identification = correction && mergeIdentification(current.item.identification, correction);

    // Check everything first, so that a bad request changes nothing.
    const checks = (identification ?? current.item.identification)?.checks ?? [];
    for (const checkId of Object.keys(patch.checkAnswers ?? {})) {
      if (!checks.some((c) => c.id === checkId)) throw new AppError('unknown_check', `This item has no check "${checkId}"`);
    }
    if (patch.listing && !current.item.listing) throw new AppError('no_listing', 'This item has no listing yet', 409);
    const photos = patch.photoOrder && reorder(current.item.photos, patch.photoOrder);
    // The cover alone does not matter to the model; which photos it gets to see does.
    const reidentify =
      !lookup &&
      photos !== undefined &&
      current.item.status !== 'waiting' &&
      sentPhotos(photos) !== sentPhotos(current.item.photos);
    if (lookup || reidentify) this.cancel(id);

    const record = this.write(id, (r) => {
      if (photos) Object.assign(r.item, cover(photos));
      if (identification) r.item.identification = identification;
      if (patch.manual) r.item.manual = patch.manual;
      if (patch.checkAnswers) r.item.checkAnswers = { ...r.item.checkAnswers, ...patch.checkAnswers };
      if (patch.listing) r.item.listing = { ...r.item.listing!, ...patch.listing, edited: true };
      for (const { url, relevant } of patch.comparableOverrides ?? []) r.overrides[url] = relevant;
      if (lookup) {
        r.item.status = 'pricing';
        r.item.sources = [];
        r.aiExcluded = {};
        delete r.item.valuation;
        delete r.item.error;
      } else if (reidentify) {
        reset(r, 'queued');
      } else if (r.item.status === 'done' || patch.manual?.length) {
        revalue(r, this.deps.settings.get());
      }
    });
    if (lookup) this.start(id, 'pricing');
    else if (reidentify) this.start(id, 'identify');
    return record.item;
  }

  /** After a settings change: verdicts of finished items follow the new threshold. */
  revalueAll(): void {
    for (const { item } of this.deps.store.listByStatus(['done'])) {
      this.write(item.id, (r) => revalue(r, this.deps.settings.get()), true);
    }
  }

  // --- Listing kit ---------------------------------------------------------------------------------------------

  writeListing(id: string, regenerate: boolean): Promise<Item> {
    return this.once(`listing:${id}`, async () => {
      const { item } = this.editable(id);
      if (item.listing && !regenerate) return item;
      if (!item.identification || item.status !== 'done') {
        throw new AppError('item_not_ready', 'The item has to be identified and priced first', 409);
      }
      const { identification, checkAnswers } = item;
      const { text, generatedBy } = await this.deps.providers.writeListing(
        identification, checkAnswers, this.deps.settings.get(), this.stopSignal.signal,
      );
      return this.write(id, (r) => {
        const price = r.item.valuation?.realisticPriceEur ?? 0;
        r.item.listing = {
          ...finishListing(text, { identification, checkAnswers }),
          // Kleinanzeigen only takes whole euros. 0 means that no price is known yet.
          priceEur: price > 0 ? Math.max(1, Math.round(price)) : 0,
          edited: false,
          generatedBy,
          createdAt: new Date().toISOString(),
        };
      }).item;
    });
  }

  enhancePhoto(id: string, photoId: string, method: 'basic' | 'codex'): Promise<Item> {
    return this.once(`enhance:${photoId}:${method}`, async () => {
      const find = () => {
        const photo = this.deps.store.get(id)?.item.photos.find((p) => p.id === photoId);
        if (!photo) throw new AppError('not_found', 'Photo not found', 404);
        return photo;
      };
      const { images, providers, settings } = this.deps;
      const original = await images.read(find());
      const enhanced =
        method === 'basic'
          ? await enhanceBasic(original)
          : await acceptEdited(original, await providers.editImage('codex-cli', original, settings.get(), this.stopSignal.signal));
      const url = await images.saveEnhanced(find(), enhanced);
      let previous: string | undefined;
      try {
        const { item } = this.write(id, (r) => {
          const photo = r.item.photos.find((p) => p.id === photoId);
          if (!photo) throw new AppError('not_found', 'Photo not found', 404); // moved or deleted meanwhile
          previous = photo.enhancedUrl;
          photo.enhancedUrl = url;
          photo.enhancedBy = method;
        });
        if (previous) await images.removeUrl(previous);
        return item;
      } catch (err) {
        await images.removeUrl(url);
        throw err;
      }
    });
  }

  private once(key: string, job: () => Promise<Item>): Promise<Item> {
    const running = this.pending.get(key);
    if (running) return running;
    const promise = job().finally(() => this.pending.delete(key));
    this.pending.set(key, promise);
    return promise;
  }

  // --- Grouping ------------------------------------------------------------------------------------------------

  /** Ids in upload order. */
  private batchItems(batchId: string, status: ItemStatus): string[] {
    return this.deps.store.listByStatus([status]).filter((r) => r.item.batchId === batchId).map((r) => r.item.id);
  }

  private startGrouping(ids: string[]): void {
    const { signal } = this.stopSignal;
    // An item merged by hand while waiting is represented by its cover and stays one item.
    const thumb = (id: string) => {
      const record = this.deps.store.get(id);
      if (!record) throw new AppError('batch_changed', 'a photo was deleted while the batch was being sorted', 409);
      return this.deps.images.readThumb(record.item.photos[0]!);
    };
    groupInChunks(
      ids,
      async (chunk) => {
        signal.throwIfAborted();
        return this.deps.providers.group(await Promise.all(chunk.map(thumb)), this.deps.settings.get(), signal);
      },
      (err) => {
        if (!(err instanceof AppError) && !signal.aborted) this.deps.log?.('Grouping failed', err);
        return err instanceof AppError ? err.message : 'unexpected error';
      },
    )
      .then((groups) => {
        if (!signal.aborted) this.applyGroups(groups);
      })
      .catch((err: unknown) => this.deps.log?.('Grouping could not be applied', err));
  }

  /** Merges and queues. Items deleted in the meantime are left out. */
  private applyGroups(groups: UnitGroup[]): void {
    for (const { ids, note } of groups) {
      const records = ids.map((id) => this.deps.store.get(id)).filter((r) => r !== undefined);
      const [first] = records;
      if (!first) continue;
      if (records.length > 1) {
        this.mergeRecords(records, 'queued');
        continue;
      }
      this.write(first.item.id, (r) => {
        r.item.status = 'queued';
        if (note) r.item.groupingNote = note;
      });
      this.start(first.item.id, 'identify');
    }
  }

  private mergeRecords(records: ItemRecord[], status: 'waiting' | 'queued'): Item {
    const [first, ...others] = records as [ItemRecord, ...ItemRecord[]];
    for (const r of records) this.cancel(r.item.id);
    const merged = this.deps.store.transaction(() => {
      for (const r of others) this.deps.store.delete(r.item.id);
      return this.change(first.item.id, (r) => {
        Object.assign(r.item, cover(records.flatMap((x) => x.item.photos)));
        // Prices entered by hand belong to the object, whichever item they were entered on.
        r.item.manual = records.find((x) => x.item.manual.length > 0)?.item.manual ?? [];
        reset(r, status);
      });
    });
    for (const r of others) this.deps.emit({ type: 'deleted', id: r.item.id });
    this.deps.emit({ type: 'item', item: merged.item });
    if (status === 'queued') this.start(first.item.id, 'identify');
    return merged.item;
  }

  // --- Runs ----------------------------------------------------------------------------------------------------

  /** Items that are being sorted cannot be changed, because the result refers to them. */
  private editable(id: string): ItemRecord {
    const record = this.deps.store.get(id);
    if (!record) throw notFound();
    if (record.item.status === 'grouping') {
      throw new AppError('grouping_in_progress', 'The photos of this batch are being sorted, try again in a moment', 409);
    }
    return record;
  }

  private cancel(id: string): void {
    this.runs.get(id)?.abort();
    this.runs.delete(id);
  }

  private start(id: string, step: 'identify' | 'pricing'): void {
    const run = new AbortController();
    this.runs.set(id, run);
    this.schedule(id, step, run);
  }

  private schedule(id: string, step: 'identify' | 'pricing', run: AbortController): void {
    const pool = step === 'identify' ? this.identifyPool : this.pricingPool;
    pool.add(async () => {
      if (!this.isCurrent(id, run)) return;
      try {
        if (step === 'identify') await this.identify(id, run);
        else await this.price(id, run);
      } catch (err) {
        if (!this.isCurrent(id, run)) return;
        if (!(err instanceof AppError)) this.deps.log?.(`Item ${id} failed`, err);
        this.runs.delete(id);
        this.write(id, (r) => {
          r.item.status = 'error';
          r.item.error =
            err instanceof AppError
              ? { code: err.code, message: err.message }
              : { code: 'internal', message: 'Unexpected error while processing this item' };
        });
      }
    });
  }

  private isCurrent(id: string, run: AbortController): boolean {
    return !this.stopSignal.signal.aborted && !run.signal.aborted && this.runs.get(id) === run;
  }

  private async identify(id: string, run: AbortController): Promise<void> {
    this.setStatus(id, 'identifying');
    const { photos } = this.deps.store.get(id)!.item;
    const images = await this.deps.images.forModel(photos);
    if (!this.isCurrent(id, run)) return;
    const result = await this.deps.providers.identify(images, photos.length, this.deps.settings.get(), run.signal);
    if (!this.isCurrent(id, run)) return;
    this.write(id, (r) => {
      r.item.identification = result.identification;
      r.item.identifiedBy = result.identifiedBy;
      // After a retry, answers stay where the same question came back.
      const known = new Set(result.identification.checks.map((c) => c.id));
      r.item.checkAnswers = Object.fromEntries(Object.entries(r.item.checkAnswers).filter(([checkId]) => known.has(checkId)));
      r.item.status = 'pricing';
    });
    this.schedule(id, 'pricing', run);
  }

  private async price(id: string, run: AbortController): Promise<void> {
    const identification = this.deps.store.get(id)?.item.identification;
    if (!identification) throw new AppError('internal', 'Item has no identification');
    const settings = this.deps.settings.get();

    const sources = await Promise.all(
      this.deps.sources.map((s) => s.search(identification.searchQueries, settings, run.signal)),
    );
    if (!this.isCurrent(id, run)) return;

    let aiExcluded: ItemRecord['aiExcluded'] = {};
    const comparables: Comparable[] = sources.flatMap((s) => s.comparables);
    if (settings.filterOutliers && comparables.length > 0) {
      try {
        aiExcluded = await this.deps.providers.judgeRelevance(identification, comparables, settings, run.signal);
      } catch (err) {
        if (!this.isCurrent(id, run)) return;
        // Prices without the check are still useful; say so instead of failing the item.
        for (const s of sources) {
          if (s.comparables.length > 0) s.message = `Listings were not checked for relevance: ${errorMessage(err)}`;
        }
      }
      if (!this.isCurrent(id, run)) return;
    }

    this.runs.delete(id);
    this.write(id, (r) => {
      r.item.sources = sources;
      r.aiExcluded = aiExcluded;
      r.item.status = 'done';
      revalue(r, this.deps.settings.get());
    });
  }

  private setStatus(id: string, status: ItemStatus): void {
    this.write(id, (r) => {
      r.item.status = status;
    });
  }

  /** Read, change and store synchronously, then tell the clients. */
  private write(id: string, change: (record: ItemRecord) => void, onlyIfChanged = false): ItemRecord {
    const before = onlyIfChanged ? JSON.stringify(this.deps.store.get(id)) : undefined;
    const record = this.change(id, change, before);
    if (before !== JSON.stringify(record)) this.deps.emit({ type: 'item', item: record.item });
    return record;
  }

  /** write() without the event, for use inside a transaction. */
  private change(id: string, change: (record: ItemRecord) => void, before?: string): ItemRecord {
    const record = this.deps.store.get(id);
    if (!record) throw notFound();
    change(record);
    if (before === JSON.stringify(record)) return record;
    record.item.updatedAt = new Date().toISOString();
    this.deps.store.save(record);
    return record;
  }
}

/** The fields of an item that follow from its photos. */
function cover(photos: Photo[]): Pick<Item, 'photos' | 'originalName' | 'imageUrl' | 'thumbUrl'> {
  const { originalName, imageUrl, thumbUrl } = photos[0]!;
  return { photos, originalName, imageUrl, thumbUrl };
}

/** Which photos the identification model gets, regardless of their order. */
const sentPhotos = (photos: Photo[]) => photos.slice(0, MAX_MODEL_PHOTOS).map((p) => p.id).sort().join();

function reorder(photos: Photo[], order: string[]): Photo[] {
  const byId = new Map(photos.map((p) => [p.id, p]));
  if (order.length !== photos.length || new Set(order).size !== order.length || !order.every((id) => byId.has(id))) {
    throw new AppError('invalid_photo_order', 'photoOrder must name every photo of the item exactly once');
  }
  return order.map((id) => byId.get(id)!);
}

/**
 * Back to the start. What the user entered stays: manual prices, decisions about comparables, answers to checks and
 * a listing edited by hand.
 */
function reset(r: ItemRecord, status: 'waiting' | 'queued'): void {
  r.item.status = status;
  r.item.sources = [];
  r.aiExcluded = {};
  delete r.item.identification;
  delete r.item.identifiedBy;
  delete r.item.valuation;
  delete r.item.error;
  delete r.item.groupingNote;
  if (!r.item.listing?.edited) delete r.item.listing;
}

const notFound = () => new AppError('not_found', 'Item not found', 404);

function revalue(record: ItemRecord, settings: Settings): void {
  const { sources, valuation } = evaluate({
    sources: record.item.sources,
    manual: record.item.manual,
    aiExcluded: record.aiExcluded,
    overrides: record.overrides,
    confidence: record.item.identification?.confidence,
    checks: record.item.identification?.checks,
    checkAnswers: record.item.checkAnswers,
    settings,
  });
  record.item.sources = sources;
  record.item.valuation = valuation;
}

function mergeIdentification(current: Identification | undefined, patch: Partial<Identification>): Identification {
  if (current) {
    const merged = { ...current, ...patch };
    // An empty string clears an optional field.
    if (!merged.brand) delete merged.brand;
    if (!merged.model) delete merged.model;
    return merged;
  }
  if (!patch.name) throw new AppError('name_required', 'This item has no identification yet; a name is needed', 409);
  return {
    category: '',
    condition: 'unknown',
    conditionNotes: { de: '', en: '' },
    summary: { de: patch.name, en: patch.name },
    searchQueries: [patch.name],
    confidence: 1, // named by the user
    checks: [],
    ...patch,
    name: patch.name,
  };
}
