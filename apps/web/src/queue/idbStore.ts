import { memoryStore, type QueuedPhoto, type QueueStore } from './queue';

const DB = 'gc-queue';
const STORE = 'photos';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function run<T>(mode: IDBTransactionMode, op: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const request = op(tx.objectStore(STORE));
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
    all: () => run('readonly', (s) => s.getAll() as IDBRequest<QueuedPhoto[]>),
    put: async (photo) => void (await run('readwrite', (s) => s.put(photo))),
    delete: async (id) => void (await run('readwrite', (s) => s.delete(id))),
  };
}
