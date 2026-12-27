import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import type { Comparable, Item, ItemStatus } from '@gc/shared';
import type { Find } from './objects.js';

export type ExcludedReason = NonNullable<Comparable['excludedReason']>;

/** An item plus the inputs that decide which comparables count. Only `item` leaves the server. */
export interface ItemRecord {
  item: Item;
  /** Comparables the AI relevance check rejected, by url. */
  aiExcluded: Record<string, ExcludedReason>;
  /** Decisions made by the user, by url. They win over every filter. */
  overrides: Record<string, boolean>;
  /** The same two for item.pieceSources, where an offer is judged as ONE piece of the set. */
  pieceExcluded?: Record<string, ExcludedReason>;
  pieceOverrides?: Record<string, boolean>;
  /** Where the photos of an item with a focus came from. item.focus is derived from it. */
  finds?: Find[];
  /**
   * Second look at an object the finder could not recognise. first/again: it is due before the item is identified, for
   * the first time or because the user asked with a retry. Afterwards how the label was obtained.
   */
  look?: 'first' | 'again' | 'readable' | 'completed';
  /**
   * What an item with status "grouping" is waiting for, so that a restart can continue. sort: its batch is being
   * sorted. find: its photo is being searched for several objects; if there is only one, the item goes to `then`.
   * Missing in items written by older versions, which only knew sorting.
   */
  grouping?: { step: 'sort'; findObjects: boolean } | { step: 'find'; then: ItemStatus };
}

interface Row {
  record: string;
}

/** Fills in what version 0 did not know. The photo takes the id of its item, because the files are named after it. */
export function upgradeRecord(record: ItemRecord): ItemRecord {
  const { item } = record;
  item.photos ??= [{ id: item.id, originalName: item.originalName, imageUrl: item.imageUrl, thumbUrl: item.thumbUrl }];
  item.checkAnswers ??= {};
  if (item.identification) item.identification.checks ??= [];
  if (item.valuation) {
    item.valuation.basis ??= 'working';
    item.valuation.basePriceEur ??= item.valuation.realisticPriceEur;
    item.valuation.adjustments ??= [];
    item.valuation.untestedCheckIds ??= [];
  }
  return record;
}

export class Store {
  readonly db: Database.Database;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    this.db = new Database(join(dataDir, 'garbage-collector.sqlite'));
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY,
        batch_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        status TEXT NOT NULL,
        record TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS items_batch ON items (batch_id);
      CREATE INDEX IF NOT EXISTS items_status ON items (status);
      CREATE TABLE IF NOT EXISTS price_cache (
        source TEXT NOT NULL,
        query TEXT NOT NULL,
        fetched_at INTEGER NOT NULL,
        result TEXT NOT NULL,
        PRIMARY KEY (source, query)
      );
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    this.migrate();
  }

  /** user_version 0 -> 1: items with one image become items with a list of photos. Files keep their names. */
  private migrate(): void {
    if ((this.db.pragma('user_version', { simple: true }) as number) >= 1) return;
    this.db.transaction(() => {
      for (const { record } of this.db.prepare('SELECT record FROM items').all() as Row[]) {
        this.save(upgradeRecord(JSON.parse(record) as ItemRecord));
      }
      this.db.pragma('user_version = 1');
    })();
  }

  /** All or nothing for changes that touch several items. */
  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  insert(records: ItemRecord[]): void {
    const stmt = this.db.prepare('INSERT INTO items (id, batch_id, created_at, status, record) VALUES (?, ?, ?, ?, ?)');
    this.db.transaction(() => {
      for (const r of records) stmt.run(r.item.id, r.item.batchId, r.item.createdAt, r.item.status, JSON.stringify(r));
    })();
  }

  get(id: string): ItemRecord | undefined {
    const row = this.db.prepare('SELECT record FROM items WHERE id = ?').get(id) as Row | undefined;
    return row && (JSON.parse(row.record) as ItemRecord);
  }

  /** Newest first. */
  list(batchId?: string): ItemRecord[] {
    const rows = (
      batchId === undefined
        ? this.db.prepare('SELECT record FROM items ORDER BY created_at DESC, rowid DESC').all()
        : this.db.prepare('SELECT record FROM items WHERE batch_id = ? ORDER BY created_at DESC, rowid DESC').all(batchId)
    ) as Row[];
    return rows.map((r) => JSON.parse(r.record) as ItemRecord);
  }

  /** Oldest first, so that a restart resumes in upload order. */
  listByStatus(statuses: ItemStatus[]): ItemRecord[] {
    const marks = statuses.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT record FROM items WHERE status IN (${marks}) ORDER BY created_at, rowid`)
      .all(...statuses) as Row[];
    return rows.map((r) => JSON.parse(r.record) as ItemRecord);
  }

  /** The item that owns a photo or a generated sales picture. */
  findByImage(imageId: string): Item | undefined {
    const rows = this.db.prepare('SELECT record FROM items WHERE instr(record, ?) > 0').all(imageId) as Row[];
    return rows.map((r) => (JSON.parse(r.record) as ItemRecord).item).find(
      (i) => i.photos.some((p) => p.id === imageId) || i.salesImages?.some((s) => s.id === imageId),
    );
  }

  save(record: ItemRecord): void {
    this.db
      .prepare('UPDATE items SET status = ?, record = ? WHERE id = ?')
      .run(record.item.status, JSON.stringify(record), record.item.id);
  }

  delete(id: string): boolean {
    return this.db.prepare('DELETE FROM items WHERE id = ?').run(id).changes > 0;
  }

  getKv<T>(key: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined;
    return row && (JSON.parse(row.value) as T);
  }

  setKv(key: string, value: unknown): void {
    this.db
      .prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value));
  }

  getCached<T>(source: string, query: string, maxAgeMs: number, now: number): T | undefined {
    const row = this.db
      .prepare('SELECT result FROM price_cache WHERE source = ? AND query = ? AND fetched_at > ?')
      .get(source, query, now - maxAgeMs) as { result: string } | undefined;
    return row && (JSON.parse(row.result) as T);
  }

  setCached(source: string, query: string, result: unknown, now: number): void {
    this.db
      .prepare('INSERT OR REPLACE INTO price_cache (source, query, fetched_at, result) VALUES (?, ?, ?, ?)')
      .run(source, query, now, JSON.stringify(result));
  }

  close(): void {
    this.db.close();
  }
}
