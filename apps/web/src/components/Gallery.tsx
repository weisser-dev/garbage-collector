import { useRef, useState } from 'react';
import type { Item } from '@gc/shared';
import { api } from '../api';
import { useI18n } from '../i18n';
import type { Run } from './run';

/** All photos of one object: look, enlarge, pick the cover, reorder, split off. */
export function Gallery({ item, name, run, busy, onSplit }: { item: Item; name: string; run: Run; busy: boolean; onSplit: (items: Item[]) => void }) {
  const { t } = useI18n();
  const [selected, setSelected] = useState<string>();
  const dialog = useRef<HTMLDialogElement>(null);
  const photos = item.photos;
  const index = Math.max(0, photos.findIndex((p) => p.id === selected));
  const photo = photos[index];
  const src = photo?.imageUrl ?? item.imageUrl;

  const reorder = (to: number) => {
    const ids = photos.map((p) => p.id);
    const [moved] = ids.splice(index, 1);
    ids.splice(to, 0, moved!);
    setSelected(moved);
    void run(() => api.patchItem(item.id, { photoOrder: ids }));
  };

  const split = () =>
    void run(async () => {
      const result = await api.splitItem(item.id, { photoIds: [photo!.id] });
      setSelected(undefined);
      onSplit(result);
    });

  return (
    <div className="gallery">
      <button type="button" className="photo-button" aria-label={t.photos.enlarge} onClick={() => dialog.current?.showModal()}>
        <img className="photo" src={src} alt={t.detail.photo(name)} />
      </button>
      {photos.length > 1 && (
        <>
          <ul className="strip" aria-label={t.photos.strip}>
            {photos.map((p, i) => (
              <li key={p.id}>
                <button type="button" aria-current={i === index ? 'true' : undefined} aria-label={t.photos.show(i + 1, photos.length)} onClick={() => setSelected(p.id)}>
                  <img src={p.thumbUrl} alt="" width="64" height="64" />
                </button>
                {i === 0 && <small className="muted">{t.photos.cover}</small>}
              </li>
            ))}
          </ul>
          <div className="photo-actions">
            <button type="button" className="button button-small" disabled={busy || index === 0} onClick={() => reorder(0)}>
              {t.photos.makeCover}
            </button>
            <button type="button" className="button button-small" disabled={busy || index === 0} onClick={() => reorder(index - 1)}>
              ← {t.photos.left}
            </button>
            <button type="button" className="button button-small" disabled={busy || index === photos.length - 1} onClick={() => reorder(index + 1)}>
              {t.photos.right} →
            </button>
            {/* A cut-out and its overview are one object by construction. */}
            {!item.focus && (
              <button type="button" className="button button-small" disabled={busy} onClick={split}>
                {t.photos.split}
              </button>
            )}
          </div>
        </>
      )}
      <dialog ref={dialog} className="lightbox" aria-label={t.detail.photo(name)} onClick={() => dialog.current?.close()}>
        <img src={src} alt={t.detail.photo(name)} />
        <button type="button" className="button">
          {t.photos.close}
        </button>
      </dialog>
    </div>
  );
}
