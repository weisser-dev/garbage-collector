import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Item, ProviderInfo, SalesImage } from '@gc/shared';
import { api, HttpError, isUnreachable } from '../api';
import { useI18n } from '../i18n';
import { downloadUrl } from '../explain';
import { ImageIcon } from './Icons';
import { Notice } from './Notice';
import type { Run } from './run';

interface Job {
  pending: boolean;
  /** Server message of the last failure; empty string = no connection. */
  error?: string;
  unavailable?: boolean;
}

/** Drawing takes minutes, so the state outlives the screen: leaving and coming back must not start a second one. */
const jobs = new Map<string, Job>();
const listeners = new Set<() => void>();
const idle: Job = { pending: false };
const setJob = (id: string, job: Job) => {
  jobs.set(id, job);
  listeners.forEach((listener) => listener());
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

async function generate(id: string, apply: (items: Item[]) => void) {
  if (jobs.get(id)?.pending) return;
  setJob(id, { pending: true });
  try {
    apply([await api.createSalesImage(id)]);
    setJob(id, idle);
  } catch (error) {
    if (error instanceof HttpError && error.code === 'image_model_unavailable') setJob(id, { pending: false, unavailable: true });
    else setJob(id, { pending: false, error: error instanceof HttpError && !isUnreachable(error) ? error.message : '' });
  }
}

const canDraw = (list: ProviderInfo[]) => list.some((p) => p.available && p.supportsImageEdit);

function Picture({ item, image, index, run, busy }: { item: Item; image: SalesImage; index: number; run: Run; busy: boolean }) {
  const { t } = useI18n();
  const [confirming, setConfirming] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const label = t.sales.alt(index + 1);
  const remove = () => (confirming ? void run(() => api.deleteSalesImage(item.id, image.id)) : setConfirming(true));
  return (
    <li>
      <button type="button" className="photo-button sales-picture" aria-label={`${t.photos.enlarge}: ${label}`} onClick={() => dialog.current?.showModal()}>
        <img src={image.thumbUrl} alt={label} />
        <span className="sales-badge">{t.sales.badge}</span>
      </button>
      <div className="photo-actions">
        <a className="button button-small" href={downloadUrl(image.imageUrl)} download aria-label={`${t.listing.download}: ${label}`}>
          {t.listing.download}
        </a>
        <button
          type="button"
          className="button button-small button-danger"
          aria-label={`${confirming ? t.detail.deleteConfirm : t.detail.delete}: ${label}`}
          disabled={busy}
          onClick={remove}
          onBlur={() => setConfirming(false)}
        >
          {confirming ? t.detail.deleteConfirm : t.detail.delete}
        </button>
      </div>
      <dialog ref={dialog} className="lightbox" aria-label={label} onClick={() => dialog.current?.close()}>
        <img src={image.imageUrl} alt={label} />
        <p>{t.sales.badge}</p>
        <button type="button" className="button">
          {t.photos.close}
        </button>
      </dialog>
    </li>
  );
}

/** The "generate picture" button and the pictures drawn so far. */
export function SalesImages({ item, run, busy, ready, apply }: { item: Item; run: Run; busy: boolean; ready: boolean; apply: (items: Item[]) => void }) {
  const { t } = useI18n();
  const job = useSyncExternalStore(subscribe, () => jobs.get(item.id) ?? idle);
  /** Assumed possible until the list says otherwise; the server still refuses if it has to. */
  const [possible, setPossible] = useState(true);
  useEffect(() => {
    api.providers().then(
      (list) => setPossible(canDraw(list)),
      () => undefined,
    );
  }, []);
  const unavailable = !possible || job.unavailable;
  const images = item.salesImages ?? [];

  return (
    <div className="sales">
      <button type="button" className="button sales-button" disabled={job.pending || unavailable || !ready} onClick={() => void generate(item.id, apply)}>
        {job.pending ? <span className="spinner" aria-hidden="true" /> : <ImageIcon />}
        {t.sales.generate}
      </button>
      <div aria-live="polite">
        {job.pending && <p className="muted">{t.sales.generating}</p>}
        {unavailable && (
          <p className="muted">
            {t.sales.unavailable} <a href="#/settings">{t.nav.settings}</a>
          </p>
        )}
      </div>
      {job.error !== undefined && <Notice tone="error">{job.error ? t.common.requestFailed(job.error) : t.sales.lost}</Notice>}
      {images.length > 0 && (
        <section className="panel" aria-labelledby="sales-heading">
          <h2 id="sales-heading">{t.sales.heading}</h2>
          <p className="warning">{t.sales.note}</p>
          <ul className="sales-images">
            {images.map((image, i) => (
              <Picture key={image.id} item={item} image={image} index={i} run={run} busy={busy} />
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
