import { useEffect, useState, type FormEvent } from 'react';
import type { Condition, Identification, Item, ManualEntry, SourceResult } from '@gc/shared';
import { api, HttpError, isUnreachable } from '../api';
import { useI18n } from '../i18n';
import { formatNumber, formatPercent, formatPrice, isBusy, priceOf } from '../format';
import { itemName } from '../components/ItemCard';
import { VerdictTag } from '../components/VerdictTag';
import { BackIcon, ExternalIcon } from '../components/Icons';
import { Loading, Notice, Unreachable } from '../components/Notice';
import type { ItemsState } from '../items/useItems';

const brandNames = { kleinanzeigen: 'Kleinanzeigen', ebay: 'eBay' };
const manualSources = ['kleinanzeigen', 'ebay'] as const;
/** Listing links come from third-party pages: only ever follow web addresses. */
const safeUrl = (url: string | undefined) => (url && /^https?:\/\//i.test(url) ? url : undefined);

type Run = (action: () => Promise<Item | void>) => Promise<boolean>;

function Comparables({ itemId, source, run, busy }: { itemId: string; source: SourceResult; run: Run; busy: boolean }) {
  const { t, locale } = useI18n();
  if (source.comparables.length === 0) return null;
  return (
    <ul className="comparables">
      {source.comparables.map((c) => {
        const href = safeUrl(c.url);
        return (
          <li key={c.url} className={c.relevant ? '' : 'is-excluded'}>
            <div className="comparable-text">
              {href ? (
                <a href={href} target="_blank" rel="noopener noreferrer">
                  {c.title}
                  <span className="visually-hidden"> ({t.detail.newTab})</span>
                </a>
              ) : (
                <span>{c.title}</span>
              )}
              <span className="comparable-meta">
                <strong>{formatPrice(c.priceEur, locale)}</strong>
                {c.shippingEur ? <span>{t.detail.shipping(formatPrice(c.shippingEur, locale))}</span> : null}
                {!c.relevant && <span className="reason">{t.detail.reason[c.excludedReason ?? 'other']}</span>}
              </span>
            </div>
            <button
              type="button"
              className="button button-small toggle"
              aria-label={`${c.relevant ? t.detail.exclude : t.detail.include}: ${c.title}`}
              disabled={busy}
              onClick={() => void run(() => api.patchItem(itemId, { comparableOverrides: [{ url: c.url, relevant: !c.relevant }] }))}
            >
              {c.relevant ? t.detail.exclude : t.detail.include}
            </button>
          </li>
        );
      })}
    </ul>
  );
}
function ManualForm({ item, run, busy }: { item: Item; run: Run; busy: boolean }) {
  const { t } = useI18n();
  const text = (n: number | undefined) => (n === undefined ? '' : String(n));
  const initial = () =>
    Object.fromEntries(
      manualSources.map((source) => {
        const entry = item.manual.find((m) => m.source === source);
        return [source, { min: text(entry?.minPriceEur), max: text(entry?.maxPriceEur), count: text(entry?.offerCount) }];
      }),
    ) as Record<(typeof manualSources)[number], { min: string; max: string; count: string }>;
  const [values, setValues] = useState(initial);
  const [invalid, setInvalid] = useState(false);
  const stored = JSON.stringify(item.manual);
  // Only reset the fields when the stored entries change, not on every live update.
  useEffect(() => setValues(initial()), [stored]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const entries: ManualEntry[] = [];
    for (const source of manualSources) {
      const v = values[source];
      if (!v.min.trim() && !v.max.trim() && !v.count.trim()) continue;
      const num = (s: string) => (s.trim() === '' ? NaN : Number(s.replace(',', '.')));
      const min = num(v.min);
      const max = v.max.trim() ? num(v.max) : undefined;
      const count = num(v.count);
      if (!(min >= 0) || !(Number.isInteger(count) && count >= 0) || (max !== undefined && !(max >= min))) {
        setInvalid(true);
        return;
      }
      entries.push({ source, minPriceEur: min, ...(max === undefined ? {} : { maxPriceEur: max }), offerCount: count });
    }
    setInvalid(false);
    void run(() => api.patchItem(item.id, { manual: entries }));
  };

  return (
    <form onSubmit={submit} className="panel" noValidate>
      <h2>{t.detail.manualTitle}</h2>
      <p className="muted">{t.detail.manualHint}</p>
      {manualSources.map((source) => (
        <fieldset key={source}>
          <legend>{brandNames[source]}</legend>
          <div className="fields-3">
            {(['min', 'max', 'count'] as const).map((key) => (
              <label className="field" key={key}>
                <span>{key === 'min' ? t.detail.manualMin : key === 'max' ? t.detail.manualMax : t.detail.manualCount}</span>
                <input
                  inputMode={key === 'count' ? 'numeric' : 'decimal'}
                  value={values[source][key]}
                  onChange={(e) => setValues({ ...values, [source]: { ...values[source], [key]: e.target.value } })}
                />
              </label>
            ))}
          </div>
        </fieldset>
      ))}
      {invalid && <Notice tone="error">{t.detail.manualInvalid}</Notice>}
      <button type="submit" className="button" disabled={busy}>
        {t.common.save}
      </button>
    </form>
  );
}

function EditForm({ item, run, busy }: { item: Item; run: Run; busy: boolean }) {
  const { t } = useI18n();
  const id = item.identification;
  const initial = () => ({
    name: id?.name ?? '',
    brand: id?.brand ?? '',
    model: id?.model ?? '',
    condition: id?.condition ?? ('unknown' as Condition),
    queries: id?.searchQueries.join('\n') ?? '',
  });
  const [values, setValues] = useState(initial);
  const [invalid, setInvalid] = useState(false);
  const stored = JSON.stringify(initial());
  useEffect(() => setValues(initial()), [stored]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const name = values.name.trim();
    if (!name) return setInvalid(true);
    setInvalid(false);
    const queries = values.queries.split('\n').map((q) => q.trim()).filter(Boolean).slice(0, 3);
    const searchQueries = queries.length ? queries : [name];
    const patch: Partial<Identification> = {
      name,
      brand: values.brand.trim(),
      model: values.model.trim(),
      condition: values.condition,
    };
    // Sending search terms triggers a new price lookup, so only send them when they changed.
    if (JSON.stringify(searchQueries) !== JSON.stringify(id?.searchQueries)) patch.searchQueries = searchQueries;
    void run(() => api.patchItem(item.id, { identification: patch }));
  };

  const field = (key: 'name' | 'brand' | 'model', label: string) => (
    <label className="field">
      <span>{label}</span>
      <input value={values[key]} aria-invalid={key === 'name' && invalid} onChange={(e) => setValues({ ...values, [key]: e.target.value })} />
    </label>
  );

  return (
    <details className="panel">
      <summary>{t.detail.editTitle}</summary>
      <form onSubmit={submit} noValidate>
        {field('name', t.detail.name)}
        {field('brand', t.detail.brand)}
        {field('model', t.detail.model)}
        <label className="field">
          <span>{t.detail.condition}</span>
          <select value={values.condition} onChange={(e) => setValues({ ...values, condition: e.target.value as Condition })}>
            {(Object.keys(t.detail.conditions) as Condition[]).map((c) => (
              <option key={c} value={c}>
                {t.detail.conditions[c]}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>{t.detail.queries}</span>
          <textarea rows={3} value={values.queries} onChange={(e) => setValues({ ...values, queries: e.target.value })} />
          <small className="muted">{t.detail.queriesHint}</small>
        </label>
        {invalid && <Notice tone="error">{t.detail.nameRequired}</Notice>}
        <button type="submit" className="button" disabled={busy}>
          {t.common.save}
        </button>
      </form>
    </details>
  );
}

export function Detail({ id, state }: { id: string; state: ItemsState }) {
  const { t, locale, language } = useI18n();
  const item = state.items.find((i) => i.id === id);
  const [missing, setMissing] = useState<'no' | 'gone' | 'unreachable'>('no');
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [confirming, setConfirming] = useState(false);
  const { apply, phase } = state;
  const known = item !== undefined;

  // A direct link may point at an item the list has not delivered.
  useEffect(() => {
    if (known || phase === 'loading') return;
    setMissing('no');
    api.item(id).then(
      (found) => apply([found]),
      (error) => setMissing(isUnreachable(error) ? 'unreachable' : 'gone'),
    );
  }, [id, known, phase, apply, attempt]);

  const back = (
    <a className="back" href="#/results">
      <BackIcon />
      {t.common.back}
    </a>
  );

  if (!item) {
    return (
      <>
        {back}
        {missing === 'gone' ? (
          <p className="empty">{t.detail.notFound}</p>
        ) : missing === 'unreachable' ? (
          <Unreachable onRetry={() => setAttempt((a) => a + 1)} />
        ) : (
          <Loading />
        )}
      </>
    );
  }

  const run: Run = async (action) => {
    setBusy(true);
    setProblem('');
    try {
      const updated = await action();
      if (updated) apply([updated]);
      return true;
    } catch (error) {
      setProblem(error instanceof HttpError && !isUnreachable(error) ? t.common.requestFailed(error.message) : t.common.unreachable);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!confirming) return setConfirming(true);
    if (await run(() => api.deleteItem(item.id))) {
      state.drop(item.id);
      window.location.hash = '#/results';
    }
  };

  const ident = item.identification;
  const name = itemName(item, t.item.unnamed);
  const valuation = item.status === 'done' ? item.valuation : undefined;
  const price = priceOf(item);

  return (
    <>
      {back}
      {problem && <Notice tone="error">{problem}</Notice>}
      <div className="detail">
        <div className="detail-about">
          <img className="photo" src={item.imageUrl} alt={t.detail.photo(name)} />
          <h1>{name}</h1>
          {ident && (ident.brand || ident.model) && <p className="muted">{[ident.brand, ident.model].filter(Boolean).join(' · ')}</p>}
          <div aria-live="polite">
            <VerdictTag item={item} />
          </div>
          {item.error && <Notice tone="error">{item.error.message}</Notice>}
          {ident && (
            <>
              <p>{ident.summary[language]}</p>
              <p>
                <strong>
                  {t.detail.condition}: {t.detail.conditions[ident.condition]}.
                </strong>{' '}
                {ident.conditionNotes[language]}
              </p>
              <p className="muted">
                {t.item.sureness(formatPercent(ident.confidence, locale))}
                {item.identifiedBy && ` · ${t.detail.identifiedBy([item.identifiedBy.provider, item.identifiedBy.model].filter(Boolean).join(' / '))}`}
              </p>
            </>
          )}
        </div>

        <div className="detail-prices">
          {valuation && (
            <section className="panel">
              <dl className="facts">
                <div className="fact-main">
                  <dt>{t.item.realistic}</dt>
                  <dd>{price === undefined ? <span className="muted">{t.item.noPrice}</span> : formatPrice(price, locale)}</dd>
                </div>
                {price !== undefined && (
                  <>
                    <div>
                      <dt>{t.item.highest}</dt>
                      <dd>{formatPrice(valuation.maxPriceEur, locale)}</dd>
                    </div>
                    <div>
                      <dt>{t.item.lowest}</dt>
                      <dd>{formatPrice(valuation.minPriceEur, locale)}</dd>
                    </div>
                    <div>
                      <dt>{t.item.median}</dt>
                      <dd>{formatPrice(valuation.medianPriceEur, locale)}</dd>
                    </div>
                    <div>
                      <dt>{t.item.chance}</dt>
                      <dd>{t.item.chanceLevel[valuation.saleChance]}</dd>
                    </div>
                  </>
                )}
                <div>
                  <dt>{t.item.offers}</dt>
                  <dd>{formatNumber(valuation.offerCount, locale)}</dd>
                </div>
              </dl>
              <p className="muted">
                {t.item.threshold(formatPrice(valuation.effectiveThresholdEur, locale))}. {t.item.chanceHint}
              </p>
            </section>
          )}

          <section>
            <h2>{t.detail.prices}</h2>
            {item.sources.length === 0 && <p className="muted">{t.detail.noSources}</p>}
            {item.sources.map((source) => (
              <section className="panel" key={source.source}>
                <header className="panel-head">
                  <h3>{source.source === 'manual' ? t.detail.manualSource : brandNames[source.source]}</h3>
                  <span className={`status status-${source.status}`}>{t.detail.sourceStatus[source.status]}</span>
                </header>
                <p className="muted">
                  {[
                    source.totalOffers === undefined ? '' : t.detail.total(source.totalOffers),
                    source.query ? t.detail.query(source.query) : '',
                    source.fromCache ? t.detail.cached : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
                {source.message && <p className="muted">{source.message}</p>}
                {safeUrl(source.searchUrl) && (
                  <a className="button button-small" href={source.searchUrl} target="_blank" rel="noopener noreferrer">
                    {t.detail.openSearch}
                    <ExternalIcon />
                    <span className="visually-hidden"> ({t.detail.newTab})</span>
                  </a>
                )}
                <Comparables itemId={item.id} source={source} run={run} busy={busy || isBusy(item)} />
              </section>
            ))}
          </section>

          <ManualForm key={`manual-${item.id}`} item={item} run={run} busy={busy || isBusy(item)} />
          <EditForm key={`edit-${item.id}`} item={item} run={run} busy={busy || isBusy(item)} />

          <div className="detail-actions">
            <button type="button" className="button" disabled={busy || isBusy(item)} onClick={() => void run(() => api.retryItem(item.id))}>
              {t.detail.rerun}
            </button>
            <button type="button" className="button button-danger" disabled={busy} onClick={() => void remove()}>
              {confirming ? t.detail.deleteConfirm : t.detail.delete}
            </button>
            {confirming && (
              <button type="button" className="button button-quiet" onClick={() => setConfirming(false)}>
                {t.common.cancel}
              </button>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
