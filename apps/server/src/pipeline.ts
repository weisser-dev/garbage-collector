import type { Comparable, Identification, Item, ItemEvent, ItemPatch, ItemStatus, Settings } from '@gc/shared';
import type { ItemRecord, Store } from './db.js';
import { AppError, errorMessage } from './errors.js';
import type { ImageStore } from './images.js';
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
  providers: Pick<Providers, 'identify' | 'judgeRelevance'>;
  sources: PriceSource[];
  concurrency: number;
  emit: (event: ItemEvent) => void;
  log?: (message: string, err: unknown) => void;
}

/**
 * queued -> identifying -> pricing -> done | error
 *
 * The status in SQLite is the queue: on start, every unfinished item is put back into the step it was in.
 * Each run of an item owns an AbortController. Deleting, retrying or correcting an item aborts the old run,
 * and a run that is no longer the current one never writes.
 */
export class Pipeline {
  private readonly runs = new Map<string, AbortController>();
  private readonly identifyPool: Pool;
  private readonly pricingPool: Pool;
  private stopped = false;

  constructor(private readonly deps: Deps) {
    this.identifyPool = new Pool(deps.concurrency);
    // Separate slots, so that waiting for the crawl delay does not hold up identification.
    this.pricingPool = new Pool(deps.concurrency);
  }

  resume(): void {
    for (const { item } of this.deps.store.listByStatus(['queued', 'identifying', 'pricing'])) {
      this.start(item.id, item.status === 'pricing' && item.identification ? 'pricing' : 'identify');
    }
  }

  stop(): void {
    this.stopped = true;
    this.identifyPool.clear();
    this.pricingPool.clear();
    for (const run of this.runs.values()) run.abort();
    this.runs.clear();
  }

  add(items: Item[]): void {
    this.deps.store.insert(items.map((item) => ({ item, aiExcluded: {}, overrides: {} })));
    for (const item of items) {
      this.deps.emit({ type: 'item', item });
      this.start(item.id, 'identify');
    }
  }

  retry(id: string): Item {
    this.cancel(id);
    // Manual prices and user decisions are the user's own input and stay.
    const record = this.write(id, (r) => {
      r.item.status = 'queued';
      r.item.sources = [];
      r.aiExcluded = {};
      delete r.item.identification;
      delete r.item.identifiedBy;
      delete r.item.valuation;
      delete r.item.error;
    });
    this.start(id, 'identify');
    return record.item;
  }

  async delete(id: string): Promise<void> {
    this.cancel(id);
    if (!this.deps.store.delete(id)) throw notFound();
    this.deps.emit({ type: 'deleted', id });
    await this.deps.images.remove(id);
  }

  patch(id: string, patch: ItemPatch): Item {
    const current = this.deps.store.get(id);
    if (!current) throw notFound();
    const correction = patch.identification;
    // New search terms, or a manual identification where there is none yet, start a new price lookup.
    const lookup = correction !== undefined && (correction.searchQueries !== undefined || !current.item.identification);
    const identification = correction && mergeIdentification(current.item.identification, correction);
    if (lookup) this.cancel(id);

    const record = this.write(id, (r) => {
      if (identification) r.item.identification = identification;
      if (patch.manual) r.item.manual = patch.manual;
      for (const { url, relevant } of patch.comparableOverrides ?? []) r.overrides[url] = relevant;
      if (lookup) {
        r.item.status = 'pricing';
        r.item.sources = [];
        r.aiExcluded = {};
        delete r.item.valuation;
        delete r.item.error;
      } else if (r.item.status === 'done' || patch.manual?.length) {
        revalue(r, this.deps.settings.get());
      }
    });
    if (lookup) this.start(id, 'pricing');
    return record.item;
  }

  /** After a settings change: verdicts of finished items follow the new threshold. */
  revalueAll(): void {
    for (const { item } of this.deps.store.listByStatus(['done'])) {
      this.write(item.id, (r) => revalue(r, this.deps.settings.get()), true);
    }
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
    return !this.stopped && !run.signal.aborted && this.runs.get(id) === run;
  }

  private async identify(id: string, run: AbortController): Promise<void> {
    this.setStatus(id, 'identifying');
    const result = await this.deps.providers.identify(this.deps.images.path(id), this.deps.settings.get(), run.signal);
    if (!this.isCurrent(id, run)) return;
    this.write(id, (r) => {
      r.item.identification = result.identification;
      r.item.identifiedBy = result.identifiedBy;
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
    const record = this.deps.store.get(id);
    if (!record) throw notFound();
    const before = onlyIfChanged ? JSON.stringify(record) : undefined;
    change(record);
    if (before === JSON.stringify(record)) return record;
    record.item.updatedAt = new Date().toISOString();
    this.deps.store.save(record);
    this.deps.emit({ type: 'item', item: record.item });
    return record;
  }
}

const notFound = () => new AppError('not_found', 'Item not found', 404);

function revalue(record: ItemRecord, settings: Settings): void {
  const { sources, valuation } = evaluate({
    sources: record.item.sources,
    manual: record.item.manual,
    aiExcluded: record.aiExcluded,
    overrides: record.overrides,
    confidence: record.item.identification?.confidence,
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
    ...patch,
    name: patch.name,
  };
}
