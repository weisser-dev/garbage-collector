// @vitest-environment node
// Node has a spec-compliant FormData that keeps file names and field order.
import { describe, expect, it, vi } from 'vitest';
import { memoryStore, UploadQueue, type QueueStore } from '../src/queue/queue';

const photo = (name: string) => ({ name, blob: new Blob([name], { type: 'image/jpeg' }) });
const ok = () => new Response('[]', { status: 200 });
const refuse = (status: number, message: string) => new Response(JSON.stringify({ error: { code: 'x', message } }), { status });
const namesIn = (init: RequestInit) => (init.body as FormData).getAll('images').map((f) => (f as File).name);

/** A fake server that records uploads and process calls in order. */
function server() {
  const log: string[] = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (url === '/api/items') log.push(`upload ${namesIn(init).join(',')}`);
    else log.push(`${url.split('/').pop()} ${(JSON.parse(init.body as string) as { grouping: string }).grouping}`);
    return ok();
  });
  return { log, fetch };
}

function setup(fetch: (url: string, init: RequestInit) => Promise<Response>, store: QueueStore = memoryStore(), isOnline = () => true) {
  return { store, queue: new UploadQueue({ store, fetch, chunkSize: 2, isOnline }) };
}

describe('upload queue', () => {
  it('collects photos and sends nothing before send()', async () => {
    const { log, fetch } = server();
    const { queue } = setup(fetch);
    await queue.add([photo('a')]);
    await queue.flush();
    expect(log).toEqual([]);
    expect(queue.getSnapshot()).toMatchObject({ drafts: [{ name: 'a' }], entries: [], grouping: 'auto' });
  });

  it('uploads on hold in chunks, fields before files, then starts the batch once', async () => {
    const forms: FormData[] = [];
    const { log, fetch } = server();
    const { queue, store } = setup(async (url, init) => {
      if (init.body instanceof FormData) forms.push(init.body);
      return fetch(url, init);
    });
    await queue.add(['a', 'b', 'c'].map(photo));
    await queue.setGrouping('together');
    await queue.send();
    expect(log).toEqual(['upload a,b', 'upload c', 'process together']);
    expect([...forms[0]!.keys()]).toEqual(['batchId', 'hold', 'images', 'images']);
    expect(forms[0]!.get('batchId')).toBe(forms[1]!.get('batchId'));
    expect(queue.getSnapshot()).toMatchObject({ drafts: [], entries: [], sent: 3, total: 3, openBatches: [] });
    expect(await store.all()).toEqual([]);
    expect(await store.batches()).toEqual([]);
  });

  it('asks for no sorting when there is only one photo', async () => {
    const { log, fetch } = server();
    const { queue } = setup(fetch);
    await queue.add([photo('a')]);
    await queue.send();
    expect(log).toEqual(['upload a', 'process separate']);
  });

  it('does not start a batch until every photo is uploaded', async () => {
    const { log, fetch } = server();
    fetch.mockImplementationOnce(async () => ok()).mockRejectedValueOnce(new TypeError('offline'));
    const { queue, store } = setup(fetch);
    await queue.add(['a', 'b', 'c'].map(photo));
    await queue.send();
    expect(log).toEqual([]);
    expect(queue.getSnapshot().entries.map((e) => e.state)).toEqual(['waiting']);
    expect(await store.batches()).toMatchObject([{ sealed: true, uploaded: 2, grouping: 'auto' }]);
    await queue.resume();
    expect(log).toEqual(['upload c', 'process auto']);
  });

  it('resumes after a restart and finishes the batch with the chosen grouping', async () => {
    const store = memoryStore();
    const first = server();
    first.fetch.mockImplementationOnce(async () => ok()).mockRejectedValueOnce(new TypeError('gone'));
    const before = setup(first.fetch, store).queue;
    await before.add(['a', 'b', 'c'].map(photo));
    await before.setGrouping('together');
    await before.send();

    const second = server();
    const after = setup(second.fetch, store).queue;
    await after.load();
    await after.resume();
    expect(second.log).toEqual(['upload c', 'process together']);
  });

  it('starts an uploaded batch after a restart when only the start was missing', async () => {
    const store = memoryStore();
    await store.putBatch({ id: 'b1', grouping: 'auto', sealed: true, uploaded: 3 });
    const { log, fetch } = server();
    fetch.mockRejectedValueOnce(new TypeError('gone'));
    const { queue } = setup(fetch, store);
    await queue.flush();
    expect(queue.getSnapshot().openBatches).toEqual(['b1']);
    await queue.resume();
    expect(log).toEqual(['process auto']);
    expect(await store.batches()).toEqual([]);
  });

  it('gives up on a batch the server refuses, so it can be started by hand', async () => {
    const store = memoryStore();
    await store.putBatch({ id: 'b1', grouping: 'auto', sealed: true, uploaded: 3 });
    const { queue } = setup(async () => refuse(409, 'no'), store);
    await queue.flush();
    expect(await store.batches()).toEqual([]);
    await expect(queue.startBatch('b1', 'separate')).rejects.toThrow('no');
  });

  it('starts a waiting batch by hand', async () => {
    const { log, fetch } = server();
    const { queue } = setup(fetch);
    await queue.startBatch('elsewhere', 'auto');
    expect(log).toEqual(['process auto']);
  });

  it('keeps drafts and their grouping across a restart', async () => {
    const store = memoryStore();
    const before = setup(server().fetch, store).queue;
    await before.add([photo('a')]);
    await before.setGrouping('separate');
    const after = setup(server().fetch, store).queue;
    await after.load();
    expect(after.getSnapshot()).toMatchObject({ drafts: [{ name: 'a' }], grouping: 'separate' });
  });

  it('does not try while offline', async () => {
    const { fetch } = server();
    const { queue } = setup(fetch, memoryStore(), () => false);
    await queue.add([photo('a')]);
    await queue.send();
    expect(fetch).not.toHaveBeenCalled();
    expect(queue.getSnapshot().entries[0]!.state).toBe('waiting');
  });

  it('isolates a rejected file and starts the batch once it is removed', async () => {
    const { log, fetch } = server();
    const { queue } = setup(async (url, init) => (init.body instanceof FormData && namesIn(init).includes('bad') ? refuse(400, 'Not an image') : fetch(url, init)));
    await queue.add(['good', 'fine', 'bad'].map(photo));
    await queue.send();
    expect(queue.getSnapshot().entries).toMatchObject([{ name: 'bad', state: 'failed', error: 'Not an image' }]);
    expect(log).toEqual(['upload good,fine']);
    await queue.resume();
    expect(queue.getSnapshot().entries[0]!.state).toBe('failed');
    await queue.remove(queue.getSnapshot().entries[0]!.id);
    expect(log).toEqual(['upload good,fine', 'process auto']);
  });

  it('treats photos left by the previous app version as single items', async () => {
    const store = memoryStore();
    await store.put({ id: '1', batchId: 'old', name: 'left-over', blob: new Blob(['x']), addedAt: 1 });
    const { log, fetch } = server();
    const { queue } = setup(fetch, store);
    await queue.flush();
    expect(log).toEqual(['upload left-over', 'process separate']);
    expect(await store.all()).toEqual([]);
  });

  it('still uploads when the device cannot store photos', async () => {
    const no = async () => Promise.reject(new Error('blocked'));
    const broken: QueueStore = { all: no, put: no, delete: no, batches: no, putBatch: no, deleteBatch: no };
    const { log, fetch } = server();
    const { queue } = setup(fetch, broken);
    await queue.add([photo('a')]);
    await queue.send();
    expect(log).toEqual(['upload a', 'process separate']);
    expect(queue.getSnapshot()).toMatchObject({ entries: [], sent: 1, persisted: false });
  });

  it.each([
    ['auto', true, true],
    ['separate', false, false],
    ['together', true, false],
  ] as const)('starts a %s batch (switch %s) with findObjects %s, also after a restart', async (grouping, chosen, sent) => {
    const store = memoryStore();
    const before = setup(server().fetch, store).queue;
    await before.add([photo('a')]);
    await before.setGrouping(grouping);
    await before.setFindObjects(chosen);
    const { fetch } = server();
    const after = setup(fetch, store).queue;
    await after.load();
    expect(after.getSnapshot().findObjects).toBe(chosen);
    await after.send();
    expect(JSON.parse(fetch.mock.calls.at(-1)![1].body as string)).toMatchObject({ findObjects: sent });
    expect(after.getSnapshot().findObjects).toBe(true);
  });
});
