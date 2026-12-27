import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { Item, Settings, Verdict } from '@gc/shared';
import { api, HttpError, isUnreachable } from '../api';
import { thresholdOf } from '../explain';
import type { UploadQueue } from '../queue/queue';
import { useI18n } from '../i18n';
import { formatNumber, formatPrice, groupByPhoto, isBusy, needsCloseup, selectItems, summarize, verdictOf, type SortKey } from '../format';
import { ItemCard, itemName } from '../components/ItemCard';
import { VerdictIcon } from '../components/Icons';
import { Loading, Notice, Unreachable } from '../components/Notice';
import type { ItemsState } from '../items/useItems';

export interface ListView {
  filter: Verdict | 'all';
  sort: SortKey;
  minPrice: string;
}

const verdicts: Verdict[] = ['green', 'yellow', 'red', 'unknown'];

/** Announces finished items to screen readers, not every progress step. */
function Announcer({ state }: { state: ItemsState }) {
  const { t } = useI18n();
  const busy = useRef(new Set<string>());
  const [message, setMessage] = useState('');
  useEffect(() => {
    for (const item of state.items) {
      if (isBusy(item)) busy.current.add(item.id);
      else if (busy.current.delete(item.id)) {
        const label = needsCloseup(item) ? t.closeup.title : item.status === 'error' ? t.status.error : t.verdict[verdictOf(item)];
        setMessage(t.results.changed(itemName(item, t.item.unnamed), label));
      }
    }
  }, [state.items, t]);
  return (
    <p className="visually-hidden" aria-live="polite">
      {message}
    </p>
  );
}

interface Props {
  state: ItemsState;
  view: ListView;
  onView: (view: ListView) => void;
  queue: UploadQueue;
  settings?: Settings;
}

export function Results({ state, view, onView, queue, settings }: Props) {
  const { t, locale } = useI18n();
  const { items, phase, live, reload } = state;
  const { openBatches } = useSyncExternalStore(queue.subscribe, queue.getSnapshot);
  /** null = not selecting; otherwise the picked ids in tap order. */
  const [picked, setPicked] = useState<string[] | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [working, setWorking] = useState(false);
  const [problem, setProblem] = useState('');

  if (phase === 'loading') return <Loading />;
  if (phase === 'error' && items.length === 0) return <Unreachable onRetry={reload} />;

  const { counts, greenSum } = summarize(items);
  const min = view.minPrice.trim() === '' ? undefined : Number(view.minPrice.replace(',', '.'));
  const shown = selectItems(items, view.filter, Number.isFinite(min) ? min : undefined, view.sort);
  // Waiting items this device is not about to start by itself.
  const stuck = items.filter((i) => i.status === 'waiting' && !openBatches.includes(i.batchId));
  const chosen = picked?.filter((id) => items.some((i) => i.id === id)) ?? [];

  const attempt = async (action: () => Promise<void>) => {
    setWorking(true);
    setProblem('');
    try {
      await action();
    } catch (error) {
      setProblem(error instanceof HttpError && !isUnreachable(error) ? t.common.requestFailed(error.message) : t.common.unreachable);
    } finally {
      setWorking(false);
    }
  };

  const startAll = () =>
    attempt(async () => {
      for (const batchId of new Set(stuck.map((i) => i.batchId))) {
        await queue.startBatch(batchId, stuck.filter((i) => i.batchId === batchId).length > 1 ? 'auto' : 'separate');
      }
      reload();
    });

  const stopSelecting = () => {
    setPicked(null);
    setConfirming(false);
  };

  const remove = (id: string) =>
    attempt(async () => {
      await api.deleteItem(id);
      state.drop(id);
    });

  const card = (item: Item) => (
    <li key={item.id}>
      <ItemCard
        item={item}
        onDelete={() => void remove(item.id)}
        selection={
          picked
            ? {
                selected: picked.includes(item.id),
                disabled: item.status === 'grouping',
                toggle: () => {
                  setConfirming(false);
                  setPicked(picked.includes(item.id) ? picked.filter((id) => id !== item.id) : [...picked, item.id]);
                },
              }
            : undefined
        }
      />
    </li>
  );

  const merge = () =>
    attempt(async () => {
      const merged = await api.mergeItems({ ids: chosen });
      state.apply([merged]);
      for (const id of chosen) if (id !== merged.id) state.drop(id);
      stopSelecting();
    });

  return (
    <>
      <div className="title-row">
        <h1>{t.results.title}</h1>
        {items.length > 0 && <span className="muted">{t.results.count(items.length)}</span>}
      </div>
      {!live && <Notice tone="error">{t.results.stale}</Notice>}
      <Announcer state={state} />
      {settings && (
        <p className="threshold-link">
          {t.results.threshold(formatPrice(thresholdOf(settings), locale))} · <a href="#/settings">{t.results.changeThreshold}</a>
        </p>
      )}
      {problem && <Notice tone="error">{problem}</Notice>}
      {stuck.length > 0 && (
        <div className="notice notice-info waiting-notice">
          <span>{t.results.waitingNotice(stuck.length)}</span>
          <button type="button" className="button button-primary" disabled={working} onClick={() => void startAll()}>
            {t.results.start}
          </button>
        </div>
      )}

      {items.length === 0 ? (
        <div className="empty">
          <img src="/logo.svg" alt="" width="88" height="88" />
          <h2>{t.results.emptyTitle}</h2>
          <p className="muted">{t.results.emptyText}</p>
          <a className="button button-primary" href="#/capture">
            {t.results.emptyAction}
          </a>
        </div>
      ) : (
        <>
          <section className="summary">
            <div className="summary-sum">
              <span className="muted">{t.results.greenSum}</span>
              <strong>{formatPrice(greenSum, locale)}</strong>
            </div>
            <div className="chips" role="group" aria-label={t.results.title}>
              <button type="button" className="chip" aria-pressed={view.filter === 'all'} onClick={() => onView({ ...view, filter: 'all' })}>
                {t.results.filterAll} <b>{formatNumber(items.length, locale)}</b>
              </button>
              {verdicts.map((v) => (
                <button key={v} type="button" className={`chip chip-${v}`} aria-pressed={view.filter === v} onClick={() => onView({ ...view, filter: view.filter === v ? 'all' : v })}>
                  <VerdictIcon verdict={v} />
                  {t.verdict[v]} <b>{formatNumber(counts[v], locale)}</b>
                </button>
              ))}
            </div>
          </section>

          <div className="toolbar">
            <label className="field">
              <span>{t.results.sortLabel}</span>
              <select value={view.sort} onChange={(e) => onView({ ...view, sort: e.target.value as SortKey })}>
                <option value="newest">{t.results.sortNewest}</option>
                <option value="price-desc">{t.results.sortPriceDesc}</option>
                <option value="price-asc">{t.results.sortPriceAsc}</option>
              </select>
            </label>
            <label className="field">
              <span>{t.results.minPrice}</span>
              <input inputMode="decimal" value={view.minPrice} onChange={(e) => onView({ ...view, minPrice: e.target.value })} />
            </label>
            <a className="button toolbar-export" href="/api/export.csv" download>
              {t.results.export}
            </a>
          </div>

          {items.length > 1 && !picked && (
            <button type="button" className="button merge-start" onClick={() => setPicked([])}>
              {t.results.mergeStart}
            </button>
          )}
          {picked && <p>{t.results.mergeHint}</p>}

          {shown.length === 0 ? (
            <p className="empty muted">{t.results.noMatch}</p>
          ) : (
            <ul className="cards">
              {groupByPhoto(shown).map((entry) => {
                if (!('items' in entry)) return card(entry);
                // The cut-out comes first, the shared overview second.
                const overview = entry.items.find((i) => i.photos.length > 1)?.photos[1];
                const title = t.results.groupTitle(entry.items.length);
                return (
                  <li key={entry.groupId} className="card-group">
                    <div className="card-group-head">
                      {overview && <img src={overview.thumbUrl} alt="" loading="lazy" width="48" height="48" />}
                      <h2>{title}</h2>
                    </div>
                    <ul className="cards" aria-label={title}>
                      {entry.items.map(card)}
                    </ul>
                  </li>
                );
              })}
            </ul>
          )}

          {picked && (
            <div className="save-bar merge-bar">
              {confirming && <p className="confirm-text">{t.results.mergeConfirm(chosen.length)}</p>}
              <button type="button" className="button button-quiet" onClick={stopSelecting}>
                {t.common.cancel}
              </button>
              <button type="button" className="button button-primary" disabled={chosen.length < 2 || working} onClick={() => (confirming ? void merge() : setConfirming(true))}>
                {confirming ? t.results.mergeYes : t.results.mergeAction(chosen.length)}
              </button>
            </div>
          )}
        </>
      )}
    </>
  );
}
