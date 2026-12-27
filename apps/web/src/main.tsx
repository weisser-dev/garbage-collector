import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Item } from '@gc/shared';
import { App } from './App';
import { transport } from './api';
import { idbStore } from './queue/idbStore';
import { UploadQueue } from './queue/queue';
import './styles.css';

async function start() {
  // Dev only: serve sample data instead of talking to the server. Removed from production builds.
  if (import.meta.env.DEV && import.meta.env.VITE_MOCK === '1') (await import('./mock')).installMock();

  let apply: (items: Item[]) => void = () => undefined;
  const queue = new UploadQueue({
    store: idbStore(),
    fetch: (url, init) => transport.fetch(url, init),
    isOnline: () => navigator.onLine,
    onUploaded: (items) => apply(items),
  });
  const onUploaded = (next: typeof apply) => {
    apply = next;
  };

  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App queue={queue} onUploaded={onUploaded} />
    </StrictMode>,
  );
}

void start();
