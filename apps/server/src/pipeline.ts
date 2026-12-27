import { randomUUID } from 'node:crypto';
import type {
  Comparable, Identification, Item, ItemEvent, ItemPatch, ItemStatus, Photo, ProcessBatchRequest, Settings, SourceResult,
} from '@gc/shared';
import type { ItemRecord, Store } from './db.js';
import { AppError, errorMessage } from './errors.js';
import { groupInChunks, type UnitGroup } from './grouping.js';
import { acceptEdited, enhanceBasic, type ImageStore, lookImages, MAX_MODEL_PHOTOS } from './images.js';
import { finishListing } from './listing.js';
import { pieceQueries, setPieces, type Wanted, wantedOffer, wrongQuantity } from './lots.js';
import { combineFocus, type Find, type FocusHint, type FoundObject, type FoundObjects, type SecondLook } from './objects.js';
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
  providers: Pick<Providers, 'identify' | 'judgeRelevance' | 'group' | 'findObjects' | 'writeListing' | 'editImage' | 'drawSalesPicture' | 'lookAgain' | 'assignCategories'>;
  sources: PriceSource[];
  concurrency: number;
  emit: (event: ItemEvent) => void;
  log?: (message: string, err: unknown) => void;
}

/** pieces: only the offers for one piece of a set are looked up again, the price of the set stays. */
type Step = 'find' | 'identify' | 'pricing' | 'pieces';

/** Code of items the finder saw but could not recognise. */
export const NEEDS_CLOSEUP = 'needs_closeup';
const NEEDS_CLOSEUP_ERROR = { code: NEEDS_CLOSEUP, message: 'Not recognisable in the overview photo; take a photo of this object alone' };
const COMPLETED_NOTE = 'Title completed from a partly covered spine - check it';
/** Each one costs minutes and quota, so a list of failed attempts has to be tidied up at some point. */
export const MAX_SALES_IMAGES = 6;
const CATEGORY_CHUNK = 40;
const CATEGORY_CALLS = 3;

/**
 * waiting -> (grouping ->) queued -> identifying -> pricing -> done | error
 *
 * "grouping" covers two steps: sorting the photos of a batch into items, then looking for several objects in items
 * with one photo. An item with several objects is replaced by one item per object. An object that could not be
 * recognised there gets a second look as the first part of "identifying" (ItemRecord.look).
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
      // A lookup for pieces only is repeated as a full one, which the cache makes cheap.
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
   * splitting undoes the merge. Sales pictures stay with the original as well.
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
    const record = this.write(id, (r) => {
      const unread = r.item.error?.code === NEEDS_CLOSEUP && (r.finds?.length ?? 0) > 0;
      const { look } = r;
      reset(r, 'queued');
      if (unread) r.look = 'again';
      else if (look) r.look = look;
      if (look === 'completed') r.item.groupingNote = COMPLETED_NOTE; // the label is still the completed one
    });
    this.start(id, 'identify');
    return record.item;
  }

  async delete(id: string): Promise<void> {
    this.cancel(id);
    const record = this.deps.store.get(id);
    if (!record) throw notFound();
    this.deps.store.delete(id);
    this.deps.emit({ type: 'deleted', id });
    await this.deps.images.removeAll(record.item);
  }

  patch(id: string, patch: ItemPatch): Item {
    const current = this.editable(id);
    const correction = patch.identification;
    // New search terms, or a manual identification where there is none yet, start a new price lookup.
    const known = current.item.identification;
    const identification = correction && mergeIdentification(known, correction);
    const pieceLookup =
      identification !== undefined &&
      pieceQueries(identification).length > 0 &&
      String(pieceQueries(identification)) !== String(pieceQueries(known));
    const lookup =
      identification !== undefined &&
      (correction!.searchQueries !== undefined ||
        !known ||
        // From set to single or back: the offers were judged against the wrong quantity. Usually served by the cache.
        wantedOffer(identification, current.item.focus).offer !== wantedOffer(known, current.item.focus).offer ||
        (pieceLookup && current.item.status !== 'done'));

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
    const piecesOnly = pieceLookup && !lookup && !reidentify;
    if (lookup || reidentify || piecesOnly) this.cancel(id);

    const record = this.write(id, (r) => {
      if (photos) Object.assign(r.item, cover(photos));
      if (identification) {
        r.item.identification = identification;
        if (lookDue(r)) delete r.look; // named by the user
      }
      if (patch.manual) r.item.manual = patch.manual;
      if (patch.checkAnswers) r.item.checkAnswers = { ...r.item.checkAnswers, ...patch.checkAnswers };
      if (patch.listing) r.item.listing = { ...r.item.listing!, ...patch.listing, edited: true };
      for (const { url, relevant } of patch.comparableOverrides ?? []) override(r, url, relevant);
      if (lookup || pieceLookup || pieceQueries(r.item.identification).length === 0) dropPieces(r);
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
        if (piecesOnly) r.item.status = 'pricing';
      }
    });
    if (lookup) this.start(id, 'pricing');
    else if (reidentify) this.start(id, 'identify');
    else if (piecesOnly) this.start(id, 'pieces');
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
          : await acceptEdited(original, await providers.editImage('codex-cli', await images.readForModel(find()), settings.get(), this.stopSignal.signal));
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

  /**
   * Gives a fixed category to items that have none, because an older version identified them or the user named them by
   * hand. Returns how many got one. A failed call leaves its items as they are for the next time; only when nothing
   * worked at all, the error is reported.
   */
  assignCategories(): Promise<number> {
    return this.once('categories', async () => {
      const { providers, settings, store, log } = this.deps;
      const open = store.list().flatMap(({ item }) =>
        item.identification && !item.identification.categoryId ? [{ id: item.id, identification: item.identification }] : [],
      );
      const chunks = Array.from({ length: Math.ceil(open.length / CATEGORY_CHUNK) }, (_, i) =>
        open.slice(i * CATEGORY_CHUNK, (i + 1) * CATEGORY_CHUNK),
      );
      let assigned = 0;
      let failure: unknown;
      const worker = async () => {
        for (let chunk = chunks.shift(); chunk; chunk = chunks.shift()) {
          try {
            const answer = await providers.assignCategories(chunk.map((o) => o.identification), settings.get(), this.stopSignal.signal);
            for (const [index, categoryId] of answer) {
              const { id, identification } = chunk[index]!;
              const now = store.get(id)?.item.identification;
              // Renamed, retried or deleted meanwhile: the answer may no longer fit.
              if (!now || now.categoryId || now.name !== identification.name) continue;
              this.write(id, (r) => {
                r.item.identification!.categoryId = categoryId;
              });
              assigned++;
            }
          } catch (err) {
            this.stopSignal.signal.throwIfAborted();
            log?.('Some items could not be sorted into categories', err);
            failure ??= err;
          }
        }
      };
      await Promise.all(Array.from({ length: CATEGORY_CALLS }, worker));
      if (assigned === 0 && failure) throw failure;
      return assigned;
    });
  }

  /** A new picture drawn from the photos. It is added to the ones that are there, the photos are not touched. */
  drawSalesImage(id: string): Promise<Item> {
    return this.once(`sales:${id}`, async () => {
      const { images, providers, settings } = this.deps;
      const record = this.editable(id);
      const { identification, photos } = record.item;
      if (!identification) throw new AppError('item_not_ready', 'The item has to be identified first', 409);
      const assertRoom = (item: Item) => {
        if ((item.salesImages?.length ?? 0) < MAX_SALES_IMAGES) return;
        throw new AppError('too_many_sales_images', `An item can have ${MAX_SALES_IMAGES} generated pictures; delete one first`, 409);
      };
      assertRoom(record.item);
      const { image, generatedBy } = await providers.drawSalesPicture(
        await images.forModel(photos), identification, settings.get(), this.stopSignal.signal, focusHint(record),
      );
      const files = await images.saveSalesImage(image);
      try {
        return this.write(id, (r) => {
          assertRoom(r.item);
          (r.item.salesImages ??= []).push({ ...files, generatedBy, createdAt: new Date().toISOString() });
        }).item;
      } catch (err) {
        await images.removeSalesImages([files]); // the item was deleted, merged or replaced meanwhile
        throw err;
      }
    });
  }

  async deleteSalesImage(id: string, imageId: string): Promise<Item> {
    const image = this.deps.store.get(id)?.item.salesImages?.find((s) => s.id === imageId);
    if (!image) throw new AppError('not_found', 'Picture not found', 404);
    const { item } = this.write(id, (r) => {
      r.item.salesImages = r.item.salesImages!.filter((s) => s.id !== imageId);
    });
    await this.deps.images.removeSalesImages([image]);
    return item;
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
    // Sales pictures stay with the item they were drawn for; those of the items that disappear go with them.
    const { images } = this.deps;
    Promise.all([images.remove(dropped), ...others.map((r) => images.removeSalesImages(r.item.salesImages))]).catch(
      (err: unknown) => this.deps.log?.('Files could not be deleted', err),
    );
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
   * when there is nothing to replace. What was known about the item (prices, listing, sales pictures) described the photo as one
   * thing and goes with it.
   */
  private async replaceByObjects(id: string, run: AbortController): Promise<Item[] | undefined> {
    const { images, providers, settings, store } = this.deps;
    const photo = store.get(id)!.item.photos[0]!;
    const found = await providers.findObjects(await images.readForModel(photo), settings.get(), run.signal);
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
    await images.removeAll(old).catch((err: unknown) => this.deps.log?.('Files could not be deleted', err));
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
    const pool = step === 'pricing' || step === 'pieces' ? this.pricingPool : this.identifyPool;
    pool.add(async () => {
      if (!this.isCurrent(id, run)) return;
      try {
        if (step === 'find') await this.find(id, run);
        else if (step === 'identify') await this.identify(id, run);
        else await this.price(id, run, step === 'pieces');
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
    if (lookDue(this.deps.store.get(id)!) && !(await this.lookAgain(id, run))) return;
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

  /**
   * Second look at an object the finder could not recognise. Returns true when the item can be identified now.
   * Otherwise it is finished: it asks for a close-up again, or it is gone, because it was no object at all.
   */
  private async lookAgain(id: string, run: AbortController): Promise<boolean> {
    const { images, providers, settings, store } = this.deps;
    const record = store.get(id)!;
    const find = record.finds?.[0];
    const overview = record.item.photos.find((p) => p.id === find?.overviewId);
    let result: SecondLook | undefined;
    let note: string | undefined;
    // Without a box there is nothing to enlarge, and the finder has seen the whole photo already.
    if (find?.focus.box && overview) {
      try {
        const views = await lookImages(await images.read(overview), find.focus.box);
        this.assertCurrent(id, run);
        result = await providers.lookAgain(views, find.focus, settings.get(), run.signal);
      } catch (err) {
        if (!this.isCurrent(id, run)) return false;
        if (!(err instanceof AppError)) this.deps.log?.(`Second look at item ${id} failed`, err);
        note = `The second look at this object failed, retry it later: ${err instanceof AppError ? err.message : 'unexpected error'}`;
      }
      if (!this.isCurrent(id, run)) return false;
    }

    const notForSale = result?.outcome === 'not_for_sale';
    // Only what was just found may vanish by itself, and never the last item that still has the photo.
    if (notForSale && record.look === 'first' && this.hasSiblings(record.item)) {
      await this.delete(id);
      return false;
    }
    if (notForSale) note = 'Probably nothing to sell; delete this item if you agree';

    const named = result?.outcome === 'readable' || result?.outcome === 'completed' ? result : undefined;
    if (!named) this.runs.delete(id);
    this.write(id, (r) => {
      if (result && !notForSale && result.label && r.finds?.[0]) {
        const [first, ...others] = r.finds;
        setFinds(r, [{ ...first, focus: { ...first.focus, label: result.label } }, ...others]);
      }
      if (named) {
        r.look = named.outcome as 'readable' | 'completed';
        if (named.outcome === 'completed') note = COMPLETED_NOTE;
      } else {
        delete r.look;
        r.item.status = 'error';
        r.item.error = NEEDS_CLOSEUP_ERROR;
      }
      if (note) r.item.groupingNote = [r.item.groupingNote, note].filter(Boolean).join(' ');
    });
    return named !== undefined;
  }

  /** Whether another item out of the same overview photo exists, which keeps a copy of it. */
  private hasSiblings({ id, batchId, focus }: Item): boolean {
    return this.deps.store.list(batchId).some(({ item }) => item.id !== id && item.focus?.groupId === focus?.groupId);
  }

  /**
   * Looks up offers for the item and, for a set with queries for one piece, offers for a single piece as well. Both go
   * through the same sources with their pauses and cache; a single item causes no additional request.
   */
  private async price(id: string, run: AbortController, piecesOnly: boolean): Promise<void> {
    const { identification, focus } = this.deps.store.get(id)?.item ?? {};
    if (!identification) throw new AppError('internal', 'Item has no identification');

    const main = piecesOnly
      ? undefined
      : await this.lookup(identification, identification.searchQueries, wantedOffer(identification, focus), run);
    if (!this.isCurrent(id, run)) return;
    const [query, ...more] = pieceQueries(identification);
    const piece =
      query === undefined
        ? undefined
        : await this.lookup(
            identification, [query, ...more], { offer: 'piece', ofSetOf: setPieces(identification)!, query }, run,
          );
    if (!this.isCurrent(id, run)) return;

    this.runs.delete(id);
    this.write(id, (r) => {
      if (main) {
        r.item.sources = main.sources;
        r.aiExcluded = main.excluded;
      }
      dropPieces(r);
      if (piece) {
        r.item.pieceSources = piece.sources;
        r.pieceExcluded = piece.excluded;
      }
      r.item.status = 'done';
      revalue(r, this.deps.settings.get());
    });
  }

  /** One round through all sources, and which of the offers are not what is wanted. Throws only when aborted. */
  private async lookup(
    identification: Identification, queries: string[], wanted: Wanted, run: AbortController,
  ): Promise<{ sources: SourceResult[]; excluded: ItemRecord['aiExcluded'] }> {
    const settings = this.deps.settings.get();
    const sources = await Promise.all(this.deps.sources.map((s) => s.search(queries, settings, run.signal)));
    run.signal.throwIfAborted();

    const comparables: Comparable[] = sources.flatMap((s) => s.comparables);
    let excluded: ItemRecord['aiExcluded'] = {};
    if (settings.filterOutliers && comparables.length > 0) {
      try {
        excluded = await this.deps.providers.judgeRelevance(identification, comparables, settings, run.signal, wanted);
      } catch (err) {
        run.signal.throwIfAborted();
        // Prices without the check are still useful; say so instead of failing the item.
        for (const s of sources) {
          if (s.comparables.length > 0) s.message = `Listings were not checked for relevance: ${errorMessage(err)}`;
        }
      }
    }
    // Last, so that it wins: one broken cup must not become the "defective" price of the set either.
    for (const c of comparables) if (wrongQuantity(c.title, wanted)) excluded[c.url] = 'different-item';
    return { sources, excluded };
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

const lookDue = (r: ItemRecord) => r.look === 'first' || r.look === 'again';

function focusHint({ item, finds = [], look }: ItemRecord): FocusHint | undefined {
  if (!item.focus) return undefined;
  const overviewIds = new Set(finds.map((f) => f.overviewId));
  const overviews = item.photos.slice(0, MAX_MODEL_PHOTOS).flatMap((p, i) => (overviewIds.has(p.id) ? [i + 1] : []));
  return { focus: item.focus, overviews, ...((look === 'readable' || look === 'completed') && { look }) };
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
 * a listing edited by hand. The focus stays too, it says which object the photos are about, and so do generated sales
 * pictures: they took minutes, and the user can delete them.
 */
function reset(r: ItemRecord, status: 'waiting' | 'queued'): void {
  r.item.status = status;
  r.item.sources = [];
  r.aiExcluded = {};
  dropPieces(r);
  delete r.item.identification;
  delete r.item.identifiedBy;
  delete r.item.valuation;
  delete r.item.error;
  delete r.item.groupingNote;
  delete r.grouping;
  delete r.look;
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
      status,
      ...cover(photos),
      focus: finds[0]!.focus,
      ...(last && found.truncated && {
        groupingNote: `The photo shows more objects than were taken (${parts.length}); photograph the rest separately or raise the limit in the settings`,
      }),
      checkAnswers: {},
      sources: [],
      manual: [],
    };
    return { item, aiExcluded: {}, overrides: {}, finds, ...(!object.clear && { look: 'first' as const }) };
  });
}

const notFound = () => new AppError('not_found', 'Item not found', 404);

function dropPieces(r: ItemRecord): void {
  delete r.item.pieceSources;
  delete r.pieceExcluded;
}

/**
 * Stores a decision of the user about one offer. The request names only the url, but the searches for the set and for
 * one piece can both have found it. Then the decision goes to the list where it changes something, and taking a
 * decision back goes to the list where it was made. Otherwise a set would end up among the single pieces.
 */
function override(r: ItemRecord, url: string, relevant: boolean): void {
  const pieceOverrides = (r.pieceOverrides ??= {});
  const lists = [
    { offers: r.item.sources, decisions: r.overrides },
    { offers: r.item.pieceSources ?? [], decisions: pieceOverrides },
  ].flatMap(({ offers, decisions }) => {
    const offer = offers.flatMap((s) => s.comparables).find((c) => c.url === url);
    return offer ? [{ changes: offer.relevant !== relevant, decisions }] : [];
  });
  if (lists.length === 0) r.overrides[url] = relevant; // decided before the lookup is back
  const changing = lists.filter((l) => l.changes);
  const decidedBefore = changing.filter((l) => l.decisions[url] === !relevant);
  const targets = [decidedBefore, changing, lists].find((l) => l.length > 0) ?? [];
  for (const { decisions } of targets) decisions[url] = relevant;
}

function revalue(record: ItemRecord, settings: Settings): void {
  const pieces = setPieces(record.item.identification) ?? 1;
  const { pieceSources: offers } = record.item;
  const { sources, pieceSources, valuation } = evaluate({
    sources: record.item.sources,
    manual: record.item.manual,
    aiExcluded: record.aiExcluded,
    overrides: record.overrides,
    confidence: record.item.identification?.confidence,
    checks: record.item.identification?.checks,
    checkAnswers: record.item.checkAnswers,
    ...(offers && pieces > 1 && {
      set: { pieces, pieceSources: offers, aiExcluded: record.pieceExcluded ?? {}, overrides: record.pieceOverrides ?? {} },
    }),
    settings,
  });
  record.item.sources = sources;
  if (pieceSources) record.item.pieceSources = pieceSources;
  record.item.valuation = valuation;
}

function mergeIdentification(current: Identification | undefined, patch: Partial<Identification>): Identification {
  if (current) {
    const merged = { ...current, ...patch };
    // An empty string clears an optional field.
    if (!merged.brand) delete merged.brand;
    if (!merged.model) delete merged.model;
    if (patch.kind === 'single') {
      merged.pieces = 1;
      delete merged.pieceSearchQueries;
    }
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
