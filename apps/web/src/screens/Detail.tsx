import { useEffect, useRef, useState, type FormEvent } from 'react';
import { CATEGORIES, type CategoryId, type Condition, type Identification, Item, ManualEntry, SourceResult } from '@gc/shared';
import { api, HttpError, isUnreachable } from '../api';
import { useI18n } from '../i18n';
import { formatNumber, formatPercent, formatPrice, isBusy, isSet, kindLine, needsCloseup, piecesOf, priceOf, verdictOf } from '../format';
import { decidedBy, explainValuation } from '../explain';
import { itemName } from '../components/ItemCard';
import { VerdictTag } from '../components/VerdictTag';
import { BackIcon, ExternalIcon, PencilIcon } from '../components/Icons';
import { Gallery } from '../components/Gallery';
import { QuickCheck } from '../components/QuickCheck';
import { ListingBlock } from '../components/Listing';
import { SalesImages } from '../components/SalesImages';
import { SetComparisonBlock } from '../components/SetComparison';
import { SetMark } from '../components/SetMark';
import type { Run } from '../components/run';
import type { UploadQueue } from '../queue/queue';
import { Loading, Notice, Unreachable } from '../components/Notice';
import type { ItemsState } from '../items/useItems';

const brandNames = { kleinanzeigen: 'Kleinanzeigen', ebay: 'eBay' };
const manualSources = ['kleinanzeigen', 'ebay'] as const;
/** Listing links come from third-party pages: only ever follow web addresses. */
const safeUrl = (url: string | undefined) => (url && /^https?:\/\//i.test(url) ? url : undefined);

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
function SourcePanel({ itemId, source, run, busy }: { itemId: string; source: SourceResult; run: Run; busy: boolean }) {
  const { t } = useI18n();
  return (
    <section className="panel">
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
      <Comparables itemId={itemId} source={source} run={run} busy={busy} />
    </section>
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
  const { t, language } = useI18n();
  const id = item.identification;
  const initial = () => ({
    name: id?.name ?? '',
    brand: id?.brand ?? '',
    model: id?.model ?? '',
    condition: id?.condition ?? ('unknown' as Condition),
    queries: id?.searchQueries.join('\n') ?? '',
    kind: id?.kind ?? ('single' as const),
    pieces: String(piecesOf(item) ?? ''),
    categoryId: id?.categoryId ?? ('' as const),
  });
  const [values, setValues] = useState(initial);
  const [invalid, setInvalid] = useState<'' | 'name' | 'pieces'>('');
  const stored = JSON.stringify(initial());
  useEffect(() => setValues(initial()), [stored]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const name = values.name.trim();
    if (!name) return setInvalid('name');
    const pieces = Number(values.pieces.trim());
    if (values.kind === 'set' && !(Number.isInteger(pieces) && pieces >= 2 && pieces <= 999)) return setInvalid('pieces');
    setInvalid('');
    const queries = values.queries.split('\n').map((q) => q.trim()).filter(Boolean).slice(0, 3);
    const searchQueries = queries.length ? queries : [name];
    const patch: Partial<Identification> = {
      name,
      brand: values.brand.trim(),
      model: values.model.trim(),
      condition: values.condition,
    };
    const before = initial();
    // Only a real change: the server may look up prices again for it.
    if (values.kind !== before.kind || (values.kind === 'set' && values.pieces.trim() !== before.pieces)) {
      patch.kind = values.kind;
      patch.pieces = values.kind === 'set' ? pieces : 1;
    }
    if (values.categoryId && values.categoryId !== id?.categoryId) patch.categoryId = values.categoryId;
    // Sending search terms triggers a new price lookup, so only send them when they changed.
    if (JSON.stringify(searchQueries) !== JSON.stringify(id?.searchQueries)) patch.searchQueries = searchQueries;
    void run(() => api.patchItem(item.id, { identification: patch }));
  };

  const field = (key: 'name' | 'brand' | 'model', label: string) => (
    <label className="field">
      <span>{label}</span>
      <input value={values[key]} aria-invalid={key === 'name' && invalid === 'name'} onChange={(e) => setValues({ ...values, [key]: e.target.value })} />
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
          <span>{t.category.label}</span>
          <select value={values.categoryId} onChange={(e) => setValues({ ...values, categoryId: e.target.value as CategoryId })}>
            {!id?.categoryId && <option value="">{t.category.none}</option>}
            {CATEGORIES.map((c) => (
              <option key={c.id} value={c.id}>
                {c[language]}
              </option>
            ))}
          </select>
        </label>
        <fieldset>
          <legend>{t.set.kind}</legend>
          <div className="segmented">
            {(['single', 'set'] as const).map((kind) => (
              <label key={kind}>
                <input type="radio" name={`kind-${item.id}`} checked={values.kind === kind} onChange={() => setValues({ ...values, kind })} />
                <span>{kind === 'set' ? t.set.name : t.set.single}</span>
              </label>
            ))}
          </div>
        </fieldset>
        {values.kind === 'set' && (
          <label className="field">
            <span>{t.set.count}</span>
            <input inputMode="numeric" value={values.pieces} aria-invalid={invalid === 'pieces'} onChange={(e) => setValues({ ...values, pieces: e.target.value })} />
          </label>
        )}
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
        {invalid && <Notice tone="error">{invalid === 'name' ? t.detail.nameRequired : t.set.countInvalid}</Notice>}
        <button type="submit" className="button" disabled={busy}>
          {t.common.save}
        </button>
      </form>
    </details>
  );
}

export function Detail({ id, state, queue }: { id: string; state: ItemsState; queue: UploadQueue }) {
  const { t, locale, language } = useI18n();
  const item = state.items.find((i) => i.id === id);
  const [missing, setMissing] = useState<'no' | 'gone' | 'unreachable'>('no');
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [open, setOpen] = useState(false);
  const [writing, setWriting] = useState(false);
  const [listingProblem, setListingProblem] = useState('');
  const [splitId, setSplitId] = useState('');
  const [finding, setFinding] = useState(false);
  const [onlyOne, setOnlyOne] = useState(false);
  const { apply, phase } = state;
  const known = item !== undefined;
  /** The item was here and vanished: merged away or replaced by one item per object. */
  const wasKnown = useRef(false);
  if (known) wasKnown.current = true;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => void (mounted.current = false);
  }, []);

  // A direct link may point at an item the list has not delivered.
  useEffect(() => {
    // While the search runs, the server removes the item before it answers with the replacements.
    if (known || finding || phase === 'loading') return;
    setMissing('no');
    api.item(id).then(
      (found) => apply([found]),
      (error) => setMissing(isUnreachable(error) ? 'unreachable' : 'gone'),
    );
  }, [id, known, finding, phase, apply, attempt]);

  const back = (
    <a className="back" href="#/results">
      <BackIcon />
      {t.common.back}
    </a>
  );

  const progress = (
    <p className="notice notice-info" role="status">
      <span className="spinner" aria-hidden="true" /> {t.objects.running}
    </p>
  );

  if (!item) {
    return (
      <>
        {back}
        {finding ? (
          progress
        ) : missing === 'gone' && wasKnown.current ? (
          <div className="empty" role="status">
            <p>{t.detail.replaced}</p>
            <a className="button button-primary" href="#/results">
              {t.detail.toResults}
            </a>
          </div>
        ) : missing === 'gone' ? (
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

  const findObjects = async () => {
    setFinding(true);
    setOnlyOne(false);
    setProblem('');
    try {
      const result = await api.findObjects(item.id);
      apply(result);
      if (result.length === 1 && result[0]!.id === item.id) {
        setOnlyOne(true);
      } else {
        if (!result.some((i) => i.id === item.id)) state.drop(item.id);
        state.reload();
        // Whoever left this screen in the meantime stays where they are.
        if (mounted.current) window.location.hash = '#/results';
      }
    } catch (error) {
      setProblem(error instanceof HttpError && !isUnreachable(error) ? t.common.requestFailed(error.message) : t.common.unreachable);
      state.reload();
    } finally {
      setFinding(false);
    }
  };

  const write = async (regenerate: boolean) => {
    setWriting(true);
    setListingProblem('');
    try {
      apply([await api.writeListing(item.id, { regenerate })]);
      setOpen(true);
    } catch (error) {
      setListingProblem(error instanceof HttpError && !isUnreachable(error) ? t.common.requestFailed(error.message) : t.common.unreachable);
    } finally {
      setWriting(false);
    }
  };

  const onListingButton = () => {
    if (item.listing) setOpen(!open);
    else void write(false);
  };

  const ident = item.identification;
  const name = itemName(item, t.item.unnamed);
  const valuation = item.status === 'done' ? item.valuation : undefined;
  const price = priceOf(item);
  const ready = item.status === 'done' && ident !== undefined;
  const verdict = verdictOf(item);
  const locked = busy || finding || isBusy(item) || item.status === 'waiting';
  const who = decidedBy(item, t, locale);
  const closeup = needsCloseup(item);
  const focus = item.focus;
  const canFind = !focus && !closeup && item.photos.length === 1 && (item.status === 'done' || item.status === 'error');

  const deleteButtons = (
    <>
      <button type="button" className="button button-danger" disabled={busy} onClick={() => void remove()}>
        {confirming ? t.detail.deleteConfirm : t.detail.delete}
      </button>
      {confirming && (
        <button type="button" className="button button-quiet" onClick={() => setConfirming(false)}>
          {t.common.cancel}
        </button>
      )}
    </>
  );

  return (
    <>
      {back}
      {problem && (
        <div className="sticky-problem">
          <Notice tone="error">{problem}</Notice>
        </div>
      )}
      {!closeup && (
        <>
          <div className="listing-top">
            <button
              type="button"
              className={`button button-big${verdict === 'green' || verdict === 'yellow' ? ' button-primary' : ''}`}
              disabled={writing || (!item.listing && !ready)}
              aria-expanded={item.listing ? open : undefined}
              onClick={onListingButton}
            >
              {writing ? <span className="spinner" aria-hidden="true" /> : <PencilIcon />}
              {!item.listing ? t.listing.create : open ? t.listing.hide : t.listing.show}
            </button>
            <div aria-live="polite">
              {writing && <p className="muted">{t.listing.writing}</p>}
              {!item.listing && !ready && <p className="muted">{t.listing.notReady}</p>}
            </div>
            {listingProblem && (
              <Notice tone="error">
                {listingProblem} {t.listing.failedHint} <a href="#/settings">{t.nav.settings}</a>
              </Notice>
            )}
          </div>
          <SalesImages item={item} run={run} busy={busy} ready={ready && !finding} apply={apply} />
          {item.listing && open && <ListingBlock key={item.id} item={item} run={run} writing={writing} onRewrite={() => void write(true)} />}
        </>
      )}

      <header className="detail-head">
        <h1>{name}</h1>
        {ident && (ident.brand || ident.model) && <p className="muted">{[ident.brand, ident.model].filter(Boolean).join(' · ')}</p>}
        {kindLine(item, language) && <p>{kindLine(item, language)}</p>}
        <div aria-live="polite" className="detail-state">
          <VerdictTag item={item} />
          <SetMark item={item} />
          {price !== undefined && <strong className="head-price">{formatPrice(price, locale)}</strong>}
        </div>
      </header>
      {item.groupingNote && <Notice>{item.groupingNote}</Notice>}
      {closeup && (
        <section className="panel closeup">
          <h2>{t.closeup.title}</h2>
          <p>{t.closeup.explain}</p>
          <div className="detail-actions">
            {deleteButtons}
            <button type="button" className="button button-quiet" disabled={locked} onClick={() => void run(() => api.retryItem(item.id))}>
              {t.detail.rerun}
            </button>
          </div>
        </section>
      )}
      {splitId && (
        <Notice>
          {t.photos.splitDone} <a href={`#/results/${encodeURIComponent(splitId)}`}>{t.photos.splitOpen}</a>
        </Notice>
      )}
      {item.status === 'waiting' && (
        <div className="notice notice-info">
          <button type="button" className="button button-primary" disabled={busy} onClick={() => void run(() => queue.startBatch(item.batchId, state.items.filter((i) => i.batchId === item.batchId && i.status === 'waiting').length > 1 ? 'auto' : 'separate'))}>
            {t.results.start}
          </button>
        </div>
      )}

      <div className="detail">
        <div className="detail-check">
          <QuickCheck item={item} run={run} disabled={isBusy(item) || item.status === 'waiting'} />
        </div>
        <div className="detail-about">
          {focus && (
            <div className="focus-info">
              <p>
                <strong>{t.detail.position}:</strong> {focus.position[language]}
                {ident?.kind === undefined && focus.pieces > 1 && <> · {t.item.pieces(focus.pieces)}</>}
              </p>
              <p className="muted">
                {t.item.fromPhoto(focus.fromPhoto, focus.ofTotal)}. {t.detail.overviewHint}
              </p>
            </div>
          )}
          <Gallery
            item={item}
            name={name}
            run={run}
            busy={locked}
            onSplit={(items) => {
              apply(items);
              setSplitId(items.find((i) => i.id !== item.id)?.id ?? '');
            }}
          />
          {item.error && !closeup && <Notice tone="error">{item.error.message}</Notice>}
          {(canFind || finding) && (
            <div className="find-several">
              {finding ? (
                progress
              ) : (
                <button type="button" className="button" disabled={busy || writing} onClick={() => void findObjects()}>
                  {t.objects.action}
                </button>
              )}
              <div aria-live="polite">{onlyOne && <p className="muted">{t.objects.onlyOne}</p>}</div>
            </div>
          )}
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
                {who && ` · ${who}`}
              </p>
            </>
          )}
        </div>

        {!closeup && (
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
                {ident?.checks.length
                  ? null
                  : explainValuation(item, t, locale, language).map((line) => <p key={line}>{line}</p>)}
                <p className="muted">
                  {t.item.threshold(formatPrice(valuation.effectiveThresholdEur, locale))}. {t.item.chanceHint}
                </p>
              </section>
            )}

            {isSet(item) && <SetComparisonBlock item={item} />}

            <section>
              <h2>{isSet(item) ? t.set.setOffers : t.detail.prices}</h2>
              {item.sources.length === 0 && <p className="muted">{t.detail.noSources}</p>}
              {item.sources.map((source) => (
                <SourcePanel key={source.source} itemId={item.id} source={source} run={run} busy={locked} />
              ))}
            </section>

            {isSet(item) && item.pieceSources?.length ? (
              <section>
                <h2>{t.set.pieceOffers}</h2>
                <p className="muted">{t.set.pieceOffersHint}</p>
                {item.pieceSources.map((source) => (
                  <SourcePanel key={source.source} itemId={item.id} source={source} run={run} busy={locked} />
                ))}
              </section>
            ) : null}

            <ManualForm key={`manual-${item.id}`} item={item} run={run} busy={locked} />
            <EditForm key={`edit-${item.id}`} item={item} run={run} busy={locked} />

            <div className="detail-actions">
              <button type="button" className="button" disabled={locked} onClick={() => void run(() => api.retryItem(item.id))}>
                {t.detail.rerun}
              </button>
              {deleteButtons}
            </div>
          </div>
        )}
      </div>
    </>
  );
}
