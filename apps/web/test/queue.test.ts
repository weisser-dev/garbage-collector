// @vitest-environment node
// Node has a spec-compliant FormData that keeps file names.
import { describe, expect, it, vi } from 'vitest';
import { memoryStore, UploadQueue, type QueueStore } from '../src/queue/queue';

const photo = (name: string) => ({ name, blob: new Blob([name], { type: 'image/jpeg' }) });
const ok = () => new Response('[]', { status: 200 });
const namesIn = (init: RequestInit) => (init.body as FormData).getAll('images').map((f) => (f as File).name);

function setup(fetch: (url: string, init: RequestInit) => Promise<Response>, store: QueueStore = memoryStore(), online = () => true) {
  return { store, queue: new UploadQueue({ store, fetch, chunkSize: 2, isOnline: online }) };
}

describe('upload queue', () => {
  it('uploads in chunks and empties the store', async () => {
    const chunks: string[][] = [];
    const { queue, store } = setup(async (url, init) => {
      expect(url).toBe('/api/items');
      expect((init.body as FormData).get('batchId')).toBeTruthy();
      chunks.push(namesIn(init));
      return ok();
    });
    await queue.add(['a', 'b', 'c'].map(photo));
    await queue.flush();
    expect(chunks).toEqual([['a', 'b'], ['c']]);
    expect(queue.getSnapshot()).toMatchObject({ entries: [], sent: 3, total: 3 });
    expect(await store.all()).toEqual([]);
  });

  it('keeps photos when the network fails and sends them on resume', async () => {
    const fetch = vi.fn(async () => ok());
    fetch.mockRejectedValueOnce(new TypeError('offline'));
    const { queue, store } = setup(fetch);
    await queue.add(['a', 'b', 'c'].map(photo));
    await queue.flush();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(queue.getSnapshot().entries.map((e) => e.state)).toEqual(['waiting', 'waiting', 'waiting']);
    expect(await store.all()).toHaveLength(3);
    await queue.resume();
    expect(queue.getSnapshot().entries).toEqual([]);
  });

  it('does not try while offline', async () => {
    const fetch = vi.fn(async () => ok());
    const { queue } = setup(fetch, memoryStore(), () => false);
    await queue.add([photo('a')]);
    await queue.flush();
    expect(fetch).not.toHaveBeenCalled();
    expect(queue.getSnapshot().entries[0]!.state).toBe('waiting');
  });

  it('isolates a rejected file and lets the user retry it', async () => {
    let reject = true;
    const { queue } = setup(async (_url, init) =>
      reject && namesIn(init).includes('bad')
        ? new Response(JSON.stringify({ error: { code: 'bad-image', message: 'Not an image' } }), { status: 400 })
        : ok(),
    );
    await queue.add(['good', 'bad'].map(photo));
    await queue.flush();
    expect(queue.getSnapshot().entries).toMatchObject([{ name: 'bad', state: 'failed', error: 'Not an image' }]);
    await queue.resume();
    expect(queue.getSnapshot().entries[0]!.state).toBe('failed');
    reject = false;
    await queue.retry();
    expect(queue.getSnapshot().entries).toEqual([]);
  });

  it('restores photos from an earlier visit', async () => {
    const store = memoryStore();
    await store.put({ id: '1', batchId: 'old', name: 'left-over', blob: new Blob(['x']), addedAt: 1 });
    const { queue } = setup(async () => ok(), store);
    await queue.load();
    expect(queue.getSnapshot().entries).toMatchObject([{ name: 'left-over', state: 'pending' }]);
    await queue.flush();
    expect(await store.all()).toEqual([]);
  });

  it('still uploads when the device cannot store photos', async () => {
    const broken: QueueStore = {
      all: async () => Promise.reject(new Error('blocked')),
      put: async () => Promise.reject(new Error('quota')),
      delete: async () => Promise.reject(new Error('blocked')),
    };
    const { queue } = setup(async () => ok(), broken);
    await queue.add([photo('a')]);
    await queue.flush();
    expect(queue.getSnapshot()).toMatchObject({ entries: [], sent: 1, persisted: false });
  });
});
