import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App, type QueueListener } from './App';
import { transport } from './api';
import { idbStore } from './queue/idbStore';
import { UploadQueue } from './queue/queue';
import './styles.css';

async function start() {
  // Dev only: serve sample data instead of talking to the server. Removed from production builds.
  if (import.meta.env.DEV && import.meta.env.VITE_MOCK === '1') (await import('./mock')).installMock();

  let items: QueueListener = { apply: () => undefined, reload: () => undefined };
  const queue = new UploadQueue({
    store: idbStore(),
    fetch: (url, init) => transport.fetch(url, init),
    isOnline: () => navigator.onLine,
    onUploaded: (uploaded) => items.apply(uploaded),
    // Reload as well: merged-away items must disappear even if their events were missed.
    onProcessed: (processed) => {
      items.apply(processed);
      items.reload();
    },
  });
  const connect = (listener: QueueListener) => {
    items = listener;
  };

  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App queue={queue} connect={connect} />
    </StrictMode>,
  );
}

void start();
