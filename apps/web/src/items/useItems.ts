import { useCallback, useEffect, useRef, useState } from 'react';
import type { Item, ItemEvent } from '@gc/shared';
import { api, transport, type EventStream } from '../api';
import { mergeFetched, upsert } from './store';

export interface ItemsState {
  items: Item[];
  /** loading until the first answer; error only while there is nothing to show. */
  phase: 'loading' | 'ready' | 'error';
  /** The live connection is currently down. */
  live: boolean;
  reload: () => void;
  apply: (items: Item[]) => void;
  drop: (id: string) => void;
}

export function useItems(): ItemsState {
  const [items, setItems] = useState<Item[]>([]);
  const [phase, setPhase] = useState<ItemsState['phase']>('loading');
  const [live, setLive] = useState(true);
  const fetches = useRef(new Set<{ touched: Set<string>; deleted: Set<string> }>());

  const apply = useCallback((incoming: Item[]) => {
    for (const f of fetches.current) for (const i of incoming) f.touched.add(i.id);
    setItems((current) => incoming.reduce(upsert, current));
  }, []);

  const drop = useCallback((id: string) => {
    for (const f of fetches.current) f.deleted.add(id);
    setItems((current) => current.filter((i) => i.id !== id));
  }, []);

  const reload = useCallback(() => {
    const marks = { touched: new Set<string>(), deleted: new Set<string>() };
    fetches.current.add(marks);
    api
      .items()
      .then((fetched) => {
        setItems((current) => mergeFetched(current, fetched, marks.touched, marks.deleted));
        setPhase('ready');
      })
      .catch(() => setPhase((p) => (p === 'ready' ? p : 'error')))
      .finally(() => fetches.current.delete(marks));
  }, []);

  useEffect(() => {
    let source: EventStream | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = 1000;
    let stopped = false;

    const connect = () => {
      if (stopped) return;
      source = transport.events('/api/events');
      // Refetch on every (re)connect: events sent in between are gone.
      source.onopen = () => {
        delay = 1000;
        setLive(true);
        reload();
      };
      source.onmessage = (message) => {
        let event: ItemEvent;
        try {
          event = JSON.parse(message.data as string) as ItemEvent;
        } catch {
          return;
        }
        if (event.type === 'item') apply([event.item]);
        else if (event.type === 'deleted') drop(event.id);
      };
      source.onerror = () => {
        setLive(false);
        source?.close();
        clearTimeout(timer);
        timer = setTimeout(connect, delay);
        delay = Math.min(delay * 2, 15000);
      };
    };

    // Phones suspend background tabs; reconnect as soon as the app is visible again.
    const wake = () => {
      if (document.visibilityState !== 'visible') return;
      clearTimeout(timer);
      source?.close();
      delay = 1000;
      connect();
    };

    reload();
    connect();
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('online', wake);
    return () => {
      stopped = true;
      clearTimeout(timer);
      source?.close();
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', wake);
    };
  }, [apply, drop, reload]);

  return { items, phase, live, reload, apply, drop };
}
