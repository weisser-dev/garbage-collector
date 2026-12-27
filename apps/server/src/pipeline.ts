import { randomUUID } from 'node:crypto';
import type {
  Comparable, Identification, Item, ItemEvent, ItemPatch, ItemStatus, Photo, ProcessBatchRequest, Settings,
} from '@gc/shared';
import type { ItemRecord, Store } from './db.js';
import { AppError, errorMessage } from './errors.js';
import { groupInChunks, type UnitGroup } from './grouping.js';
import { acceptEdited, enhanceBasic, type ImageStore, MAX_MODEL_PHOTOS } from './images.js';
import { finishListing } from './listing.js';
import { combineFocus, type Find, type FocusHint, type FoundObject, type FoundObjects } from './objects.js';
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
  providers: Pick<Providers, 'identify' | 'judgeRelevance' | 'group' | 'findObjects' | 'writeListing' | 'editImage'>;
  sources: PriceSource[];
  concurrency: number;
  emit: (event: ItemEvent) => void;
  log?: (message: string, err: unknown) => void;
}

type Step = 'find' | 'identify' | 'pricing';

/** Code of items the finder saw but could not recognise. */
export const NEEDS_CLOSEUP = 'needs_closeup';

/**
 * waiting -> (grouping ->) queued -> identifying -> pricing -> done | error
 *
 * "grouping" covers two steps: sorting the photos of a batch into items, then looking for several objects in items
 * with one photo. An item with several objects is replaced by one item per object.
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
  /** One listing, clean-up or search for objects per key at a time; a second request gets the result of the first. */
  private readonly pending = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: Deps) {
    this.identifyPool = new Pool(deps.concurrency);
    // Separate slots, so that waiting for the crawl delay does not hold up identification.
    this.pricingPool = new Pool(deps.concurrency);
  }

  resume(): void {
    for (const { item } of this.deps.store.listByStatus(['queued', 'identifying', 'pricing'])) {
      this.start(item.id, item.status === 'pricing' && item.identification ? 'pricing' : 'identify');
    }
    const sorting = new Map<string, { ids: string[]; findObjects: boolean }>();
    for (const { item, grouping } of this.deps.store.listByStatus(['grouping'])) {
      if (grouping?.step === 'find') {
        this.start(item.id, 'find');
        continue;
      }
      const findObjects = grouping?.findObjects ?? false;
      const key = `${item.batchId} ${findObjects}`;
      const batch = sorting.get(key) ?? { ids: [], findObjects };
      batch.ids.push(item.id);
      sorting.set(key, batch);
    }
    for (const { ids, findObjects } of sorting.values()) this.startGrouping(ids, findObjects);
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
  processBatch(batchId: string, grouping: ProcessBatchRequest['grouping'], findObjects = true): Item[] {
    const waiting = this.batchItems(batchId, 'waiting');
    if (grouping === 'together') {
      this.applyGroups([{ ids: waiting }], false);
    } else {
      // Objects that were already found in a held photo are single things; their cut-outs are not sorted again.
      const [found, photos] = partition(waiting, (id) => this.deps.store.get(id)!.item.focus !== undefined);
      const sort = grouping === 'auto' && photos.length > 1;
      this.applyGroups([...found, ...(sort ? [] : photos)].map((id) => ({ ids: [id] })), findObjects);
      if (sort) {
        for (const id of photos) {
          this.write(id, (r) => {
            r.item.status = 'grouping';
            r.grouping = { step: 'sort', findObjects };
          });
        }
        this.startGrouping(photos, findObjects);
      }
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

  /**
   * Moves photos to one new item. Both start again, unless the item was still waiting.
   *
   * The focus stays with the original, even if its cut-out is moved: the overview alone still needs it. The new item
   * gets none. Exception: when several found objects were merged, each one leaves together with its cut-out, so that
   * splitting undoes the merge.
   */
  split(id: string, photoIds: string[]): Item[] {
    const { item, finds = [] } = this.editable(id);
    const chosen = new Set(photoIds);
    const moved = item.photos.filter((p) => chosen.has(p.id));
    if (chosen.size === 0 || moved.length !== chosen.size) throw new AppError('invalid_split', 'Unknown photo id');
    if (moved.length === item.photos.length) throw new AppError('invalid_split', 'At least one photo must stay');

    this.cancel(id);
    const status = item.status === 'waiting' ? 'waiting' : 'queued';
    const [leaving, staying] = partition(finds, (f) => chosen.has(f.photoId));
    const movedFinds = staying.length > 0 ? leaving : [];
    const movedFocus = combineFocus(movedFinds);
    const created: Item = {
      id: randomUUID(),
      batchId: item.batchId,
      createdAt: item.createdAt, // stays next to the original in the list
      updatedAt: new Date().toISOString(),
      status,
      ...cover(moved),
      ...(movedFocus && { focus: movedFocus }),
      checkAnswers: {},
      sources: [],
      manual: [],
    };
    const original = this.deps.store.transaction(() => {
      this.deps.store.insert([{ item: created, aiExcluded: {}, overrides: {}, ...(movedFocus && { finds: movedFinds }) }]);
      return this.change(id, (r) => {
        Object.assign(r.item, cover(item.photos.filter((p) => !chosen.has(p.id))));
        setFinds(r, staying.length > 0 ? staying : finds);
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
      const { item, finds = [] } = this.editable(id);
      if (item.listing && !regenerate) return item;
      if (!item.identification || item.status !== 'done') {
        throw new AppError('item_not_ready', 'The item has to be identified and priced first', 409);
      }
      const { identification, checkAnswers } = item;
      const { text, generatedBy } = await this.deps.providers.writeListing(
        identification, checkAnswers, this.deps.settings.get(), this.stopSignal.signal,
        // Without the overview, the photos of the ad show nothing else that would need a word.
        finds.some((f) => item.photos.some((p) => p.id === f.overviewId)) ? item.focus : undefined,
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

  /** Keys start with the kind of job, so one key always stands for one type of result. */
  private once<T>(key: string, job: () => Promise<T>): Promise<T> {
    const running = this.pending.get(key);
    if (running) return running as Promise<T>;
    const promise = job().finally(() => this.pending.delete(key));
    this.pending.set(key, promise);
    return promise;
  }

  // --- Grouping ------------------------------------------------------------------------------------------------

  /** Ids in upload order. */
  private batchItems(batchId: string, status: ItemStatus): string[] {
    return this.deps.store.listByStatus([status]).filter((r) => r.item.batchId === batchId).map((r) => r.item.id);
  }

  private startGrouping(ids: string[], findObjects: boolean): void {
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
        if (!signal.aborted) this.applyGroups(groups, findObjects);
      })
      .catch((err: unknown) => this.deps.log?.('Grouping could not be applied', err));
  }

  /** Merges and queues, or looks for objects first. Items deleted in the meantime are left out. */
  private applyGroups(groups: UnitGroup[], findObjects: boolean): void {
    for (const { ids, note } of groups) {
      const records = ids.map((id) => this.deps.store.get(id)).filter((r) => r !== undefined);
      const [first] = records;
      if (!first) continue;
      if (records.length > 1) {
        this.mergeRecords(records, 'queued');
        continue;
      }
      const find = findObjects && first.item.photos.length === 1 && !first.item.focus;
      this.write(first.item.id, (r) => {
        if (note) r.item.groupingNote = note;
        delete r.grouping;
        r.item.status = find ? 'grouping' : 'queued';
        if (find) r.grouping = { step: 'find', then: 'queued' };
      });
      this.start(first.item.id, find ? 'find' : 'identify');
    }
  }

  private mergeRecords(records: ItemRecord[], status: 'waiting' | 'queued'): Item {
    const [first, ...others] = records as [ItemRecord, ...ItemRecord[]];
    for (const r of records) this.cancel(r.item.id);
    // Merging a close-up into a found object keeps the focus, whichever of the two survives. Merging objects from the
    // same overview makes them one lot (combineFocus), and that overview is kept once.
    const { finds, repeated } = joinFinds(records.flatMap((r) => r.finds ?? []));
    const [dropped, photos] = partition(records.flatMap((r) => r.item.photos), (p) => repeated.has(p.id));
    const merged = this.deps.store.transaction(() => {
      for (const r of others) this.deps.store.delete(r.item.id);
      return this.change(first.item.id, (r) => {
        Object.assign(r.item, cover(photos));
        setFinds(r, finds);
        // Prices entered by hand belong to the object, whichever item they were entered on.
        r.item.manual = records.find((x) => x.item.manual.length > 0)?.item.manual ?? [];
        reset(r, status);
      });
    });
    for (const r of others) this.deps.emit({ type: 'deleted', id: r.item.id });
    this.deps.emit({ type: 'item', item: merged.item });
    if (dropped.length > 0) {
      this.deps.images.remove(dropped).catch((err: unknown) => this.deps.log?.('Files could not be deleted', err));
    }
    if (status === 'queued') this.start(first.item.id, 'identify');
    return merged.item;
  }

  // --- Several objects in one photo ----------------------------------------------------------------------------

  /** On request, for one item. A failure or a single object leaves the item as it was. */
  findObjects(id: string): Promise<Item[]> {
    return this.once(`objects:${id}`, async () => {
      const { item } = this.editable(id);
      if (item.photos.length !== 1) {
        throw new AppError('several_photos', 'Only items with exactly one photo can be searched for objects', 409);
      }
      this.cancel(id);
      this.write(id, (r) => {
        r.grouping = { step: 'find', then: r.item.status };
        r.item.status = 'grouping';
      });
      const run = new AbortController();
      this.runs.set(id, run);
      try {
        // Not through the pool: the user is waiting for the answer, possibly behind a whole batch.
        const items = await this.replaceByObjects(id, run);
        return items ?? [this.leaveFind(id)];
      } catch (err) {
        // After a shutdown the search continues on the next start.
        if (this.isCurrent(id, run)) this.leaveFind(id);
        if (!this.deps.store.get(id)) throw notFound();
        throw err;
      }
    });
  }

  /** The same as a step of a batch. A failure must not lose the photo, so it continues as one item. */
  private async find(id: string, run: AbortController): Promise<void> {
    let note: string | undefined;
    try {
      if (await this.replaceByObjects(id, run)) return;
    } catch (err) {
      if (!this.isCurrent(id, run)) return;
      if (!(err instanceof AppError)) this.deps.log?.(`Search for objects in item ${id} failed`, err);
      note = `Could not check whether this photo shows several objects: ${err instanceof AppError ? err.message : 'unexpected error'}`;
    }
    this.leaveFind(id, note);
  }

  /** Ends the search with the item still there: back to the status before, and on with the work it stands for. */
  private leaveFind(id: string, note?: string): Item {
    this.cancel(id);
    const { item } = this.write(id, (r) => {
      r.item.status = r.grouping?.step === 'find' ? r.grouping.then : 'queued';
      delete r.grouping;
      if (note) r.item.groupingNote = [r.item.groupingNote, note].filter(Boolean).join(' ');
      if (r.item.status === 'done') revalue(r, this.deps.settings.get()); // the settings may have changed meanwhile
    });
    if (item.status === 'queued' || item.status === 'identifying') this.start(id, 'identify');
    if (item.status === 'pricing') this.start(id, 'pricing');
    return item;
  }

  /**
   * Asks the model and, if there is more than one object, replaces the item by one item per object. Returns undefined
   * when there is nothing to replace. What was known about the item (prices, listing) described the photo as one
   * thing and goes with it.
   */
  private async replaceByObjects(id: string, run: AbortController): Promise<Item[] | undefined> {
    const { images, providers, settings, store } = this.deps;
    const photo = store.get(id)!.item.photos[0]!;
    const found = await providers.findObjects(await images.read(photo), settings.get(), run.signal);
    this.assertCurrent(id, run);
    if (found.objects.length < 2) return undefined;

    const files: Photo[] = [];
    let records: ItemRecord[];
    let old: Item;
    try {
      const parts: ObjectPhotos[] = [];
      for (const object of found.objects) {
        const cutOut = object.box && (await images.cutOut(photo, object.box));
        if (cutOut) files.push(cutOut);
        const overview = await images.duplicate(photo);
        files.push(overview);
        parts.push({ object, cutOut, overview });
      }
      this.assertCurrent(id, run);
      const current = store.get(id)!;
      old = current.item;
      const then = current.grouping?.step === 'find' && current.grouping.then === 'waiting' ? 'waiting' : 'queued';
      records = objectRecords(old, parts, found, then);
      store.transaction(() => {
        store.delete(id);
        store.insert(records);
      });
    } catch (err) {
      await images.remove(files);
      throw err;
    }

    this.cancel(id);
    this.deps.emit({ type: 'deleted', id });
    for (const { item } of records) {
      this.deps.emit({ type: 'item', item });
      if (item.status === 'queued') this.start(item.id, 'identify');
    }
    await images.remove(old.photos).catch((err: unknown) => this.deps.log?.('Files could not be deleted', err));
    return records.map((r) => r.item);
  }

  private assertCurrent(id: string, run: AbortController): void {
    if (!this.isCurrent(id, run)) throw new AppError('cancelled', 'Cancelled', 409);
  }

  // --- Runs ----------------------------------------------------------------------------------------------------

  /** Items that are being sorted cannot be changed, because the result refers to them. */
  private editable(id: string): ItemRecord {
    const record = this.deps.store.get(id);
    if (!record) throw notFound();
    if (record.item.status === 'grouping') {
      throw new AppError('grouping_in_progress', 'The photos of this batch are being sorted or searched for objects, try again in a moment', 409);
    }
    return record;
  }

  private cancel(id: string): void {
    this.runs.get(id)?.abort();
    this.runs.delete(id);
  }

  private start(id: string, step: Step): void {
    const run = new AbortController();
    this.runs.set(id, run);
    this.schedule(id, step, run);
  }

  private schedule(id: string, step: Step, run: AbortController): void {
    const pool = step === 'pricing' ? this.pricingPool : this.identifyPool;
    pool.add(async () => {
      if (!this.isCurrent(id, run)) return;
      try {
        if (step === 'find') await this.find(id, run);
        else if (step === 'identify') await this.identify(id, run);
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
    const record = this.deps.store.get(id)!;
    const { photos } = record.item;
    const images = await this.deps.images.forModel(photos);
    if (!this.isCurrent(id, run)) return;
    const result = await this.deps.providers.identify(
      images, photos.length, this.deps.settings.get(), run.signal, focusHint(record),
    );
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
    const { identification, focus } = this.deps.store.get(id)?.item ?? {};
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
        aiExcluded = await this.deps.providers.judgeRelevance(
          identification, comparables, settings, run.signal, focus?.pieces,
        );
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

function focusHint({ item, finds = [] }: ItemRecord): FocusHint | undefined {
  if (!item.focus) return undefined;
  const overviewIds = new Set(finds.map((f) => f.overviewId));
  const overviews = item.photos.slice(0, MAX_MODEL_PHOTOS).flatMap((p, i) => (overviewIds.has(p.id) ? [i + 1] : []));
  return { focus: item.focus, overviews };
}

function setFinds(r: ItemRecord, finds: Find[]): void {
  delete r.finds;
  delete r.item.focus;
  const focus = combineFocus(finds);
  if (!focus) return;
  r.finds = finds;
  r.item.focus = focus;
}

/** Finds of several items for one item. repeated: ids of overview photos that are already there once. */
function joinFinds(all: Find[]): { finds: Find[]; repeated: Set<string> } {
  const overviews = new Map<string, string>(); // groupId -> photo id
  const repeated = new Set<string>();
  const finds = all.map((f) => {
    const kept = overviews.get(f.focus.groupId);
    if (kept === undefined) overviews.set(f.focus.groupId, f.overviewId);
    // An object without a cut-out is represented by its own overview, so that one stays.
    if (kept === undefined || f.photoId === f.overviewId || kept === f.overviewId) return f;
    repeated.add(f.overviewId);
    return { ...f, overviewId: kept };
  });
  return { finds, repeated };
}

function partition<T>(list: T[], test: (value: T) => boolean): [T[], T[]] {
  return [list.filter(test), list.filter((v) => !test(v))];
}

function reorder(photos: Photo[], order: string[]): Photo[] {
  const byId = new Map(photos.map((p) => [p.id, p]));
  if (order.length !== photos.length || new Set(order).size !== order.length || !order.every((id) => byId.has(id))) {
    throw new AppError('invalid_photo_order', 'photoOrder must name every photo of the item exactly once');
  }
  return order.map((id) => byId.get(id)!);
}

/**
 * Back to the start. What the user entered stays: manual prices, decisions about comparables, answers to checks and
 * a listing edited by hand. The focus stays too, it says which object the photos are about.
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
  delete r.grouping;
  if (!r.item.listing?.edited) delete r.item.listing;
}

interface ObjectPhotos {
  object: FoundObject;
  cutOut?: Photo;
  overview: Photo;
}

/** One new item per object, in the order the model gave. */
function objectRecords(old: Item, parts: ObjectPhotos[], found: FoundObjects, status: 'waiting' | 'queued'): ItemRecord[] {
  const now = new Date().toISOString();
  const groupId = randomUUID();
  return parts.map(({ object, cutOut, overview }, i) => {
    const photos = cutOut ? [cutOut, overview] : [overview];
    const { label, position, box, pieces } = object;
    const finds: Find[] = [
      {
        focus: { label, position, ...(box && { box }), pieces, fromPhoto: old.originalName, groupId, ofTotal: parts.length },
        photoId: photos[0]!.id,
        overviewId: overview.id,
      },
    ];
    const last = i === parts.length - 1;
    const item: Item = {
      id: randomUUID(),
      batchId: old.batchId,
      createdAt: old.createdAt, // stays where the photo was in the list
      updatedAt: now,
      status: object.clear ? status : 'error',
      ...cover(photos),
      focus: finds[0]!.focus,
      ...(last && found.truncated && {
        groupingNote: `The photo shows more objects than were taken (${parts.length}); photograph the rest separately or raise the limit in the settings`,
      }),
      checkAnswers: {},
      sources: [],
      manual: [],
      ...(!object.clear && {
        error: { code: NEEDS_CLOSEUP, message: 'Not recognisable in the overview photo; take a photo of this object alone' },
      }),
    };
    return { item, aiExcluded: {}, overrides: {}, finds };
  });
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
