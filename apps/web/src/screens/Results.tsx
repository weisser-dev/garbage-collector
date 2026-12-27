import { useEffect, useRef, useState } from 'react';
import type { Verdict } from '@gc/shared';
import { useI18n } from '../i18n';
import { formatNumber, formatPrice, isBusy, selectItems, summarize, verdictOf, type SortKey } from '../format';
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
        const label = item.status === 'error' ? t.status.error : t.verdict[verdictOf(item)];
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

export function Results({ state, view, onView }: { state: ItemsState; view: ListView; onView: (view: ListView) => void }) {
  const { t, locale } = useI18n();
  const { items, phase, live, reload } = state;

  if (phase === 'loading') return <Loading />;
  if (phase === 'error' && items.length === 0) return <Unreachable onRetry={reload} />;

  const { counts, greenSum } = summarize(items);
  const min = view.minPrice.trim() === '' ? undefined : Number(view.minPrice.replace(',', '.'));
  const shown = selectItems(items, view.filter, Number.isFinite(min) ? min : undefined, view.sort);

  return (
    <>
      <div className="title-row">
        <h1>{t.results.title}</h1>
        {items.length > 0 && <span className="muted">{t.results.count(items.length)}</span>}
      </div>
      {!live && <Notice tone="error">{t.results.stale}</Notice>}
      <Announcer state={state} />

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

          {shown.length === 0 ? (
            <p className="empty muted">{t.results.noMatch}</p>
          ) : (
            <ul className="cards">
              {shown.map((item) => (
                <li key={item.id}>
                  <ItemCard item={item} />
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </>
  );
}
