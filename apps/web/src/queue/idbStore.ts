import { memoryStore, type BatchRecord, type QueuedPhoto, type QueueStore } from './queue';

const DB = 'gc-queue';
const PHOTOS = 'photos';
const BATCHES = 'batches';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB, 2);
    request.onupgradeneeded = () => {
      for (const name of [PHOTOS, BATCHES]) {
        if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function run<T>(store: string, mode: IDBTransactionMode, op: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(store, mode);
      const request = op(tx.objectStore(store));
      tx.oncomplete = () => resolve(request.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export function idbStore(): QueueStore {
  if (typeof indexedDB === 'undefined') return memoryStore();
  return {
    all: () => run(PHOTOS, 'readonly', (s) => s.getAll() as IDBRequest<QueuedPhoto[]>),
    put: async (photo) => void (await run(PHOTOS, 'readwrite', (s) => s.put(photo))),
    delete: async (id) => void (await run(PHOTOS, 'readwrite', (s) => s.delete(id))),
    batches: () => run(BATCHES, 'readonly', (s) => s.getAll() as IDBRequest<BatchRecord[]>),
    putBatch: async (batch) => void (await run(BATCHES, 'readwrite', (s) => s.put(batch))),
    deleteBatch: async (id) => void (await run(BATCHES, 'readwrite', (s) => s.delete(id))),
  };
}
