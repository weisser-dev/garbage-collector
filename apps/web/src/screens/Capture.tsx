import { useEffect, useRef, useState, useSyncExternalStore, type DragEvent } from 'react';
import { useI18n } from '../i18n';
import { CameraIcon, PhotosIcon } from '../components/Icons';
import { Notice } from '../components/Notice';
import type { QueueEntry, UploadQueue } from '../queue/queue';

const isImage = (file: File) => file.type.startsWith('image/') || /\.(jpe?g|png|webp|heic|heif|gif|avif)$/i.test(file.name);

function Preview({ entry }: { entry: QueueEntry }) {
  // The snapshot copies entries but keeps the same blob, so the URL stays stable.
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const next = URL.createObjectURL(entry.blob);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [entry.blob]);
  return <img className="thumb thumb-small" src={url} alt="" width="56" height="56" />;
}

export function Capture({ queue }: { queue: UploadQueue }) {
  const { t } = useI18n();
  const { entries, sent, total, persisted } = useSyncExternalStore(queue.subscribe, queue.getSnapshot);
  const [skipped, setSkipped] = useState(0);
  const [dragging, setDragging] = useState(false);
  const camera = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLInputElement>(null);

  const add = async (list: FileList | null) => {
    const files = Array.from(list ?? []);
    const images = files.filter(isImage);
    setSkipped(files.length - images.length);
    if (images.length === 0) return;
    await queue.add(images.map((f) => ({ name: f.name, blob: f })));
    await queue.flush();
  };

  const onDrop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    void add(event.dataTransfer.files);
  };

  const open = entries.length > 0;
  const stuck = entries.some((e) => e.state === 'failed' || e.state === 'waiting');

  const input = (ref: typeof camera, label: string, extra: { capture?: 'environment'; multiple?: boolean }) => (
    <input
      ref={ref}
      type="file"
      accept="image/*"
      aria-label={label}
      className="visually-hidden"
      tabIndex={-1}
      onChange={(e) => {
        void add(e.target.files);
        e.target.value = '';
      }}
      {...extra}
    />
  );

  return (
    <div
      className="capture"
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={onDrop}
    >
      <section className={`hero${dragging ? ' is-dragging' : ''}`}>
        <h1>{t.capture.title}</h1>
        <p className="lead">{t.capture.lead}</p>
        <div className="capture-actions">
          <button type="button" className="button button-primary button-big" onClick={() => camera.current?.click()}>
            <CameraIcon />
            {t.capture.take}
          </button>
          <button type="button" className="button button-big" onClick={() => picker.current?.click()}>
            <PhotosIcon />
            {t.capture.choose}
          </button>
        </div>
        <p className="drop-hint muted">{t.capture.drop}</p>
        {input(camera, t.capture.take, { capture: 'environment' })}
        {input(picker, t.capture.choose, { multiple: true })}
      </section>

      {skipped > 0 && <Notice tone="error">{t.capture.notImages(skipped)}</Notice>}
      {!persisted && open && <Notice tone="error">{t.capture.notStored}</Notice>}

      <div aria-live="polite">
        {open && (
          <section className="panel">
            <header className="panel-head">
              <h2>{t.capture.queueTitle}</h2>
              <span className="muted">{t.capture.queueCount(entries.length)}</span>
            </header>
            <progress max={total} value={sent} aria-label={t.capture.progress(sent, total)} />
            <p className="muted">{t.capture.progress(sent, total)}</p>
            <ul className="queue">
              {entries.map((entry) => (
                <li key={entry.id}>
                  <Preview entry={entry} />
                  <div className="queue-text">
                    <span className="queue-name">{entry.name}</span>
                    <span className={entry.state === 'failed' ? 'error-text' : 'muted'}>
                      {t.capture[entry.state]}
                      {entry.error ? `: ${entry.error}` : ''}
                    </span>
                  </div>
                  {(entry.state === 'failed' || entry.state === 'waiting') && (
                    <div className="queue-actions">
                      <button type="button" className="button button-small" onClick={() => void queue.retry(entry.id)}>
                        {t.common.retry}
                      </button>
                      <button type="button" className="button button-small button-quiet" onClick={() => void queue.remove(entry.id)}>
                        {t.common.remove}
                      </button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
            {stuck && entries.length > 1 && (
              <button type="button" className="button" onClick={() => void queue.retry()}>
                {t.capture.retryAll}
              </button>
            )}
          </section>
        )}
        {!open && sent > 0 && (
          <Notice>
            <span>{t.capture.allSent(sent)}</span> <a href="#/results">{t.capture.showResults}</a>
          </Notice>
        )}
      </div>

      <section className="tips">
        <h2>{t.capture.tipsTitle}</h2>
        <ul>
          {t.capture.tips.map((tip) => (
            <li key={tip}>{tip}</li>
          ))}
        </ul>
      </section>
    </div>
  );
}
