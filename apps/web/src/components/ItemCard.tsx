import { useState } from 'react';
import type { Item } from '@gc/shared';
import { useI18n } from '../i18n';
import { formatNumber, formatPercent, formatPrice, kindLine, needsCloseup, priceOf, verdictOf } from '../format';
import { decidedBy, needsCheck, setCardLine } from '../explain';
import { CheckIcon } from './Icons';
import { VerdictTag } from './VerdictTag';
import { SetMark } from './SetMark';

export function itemName(item: Item, fallback: string): string {
  return item.identification?.name || item.focus?.label || item.originalName || fallback;
}

export interface Selection {
  selected: boolean;
  disabled: boolean;
  toggle: () => void;
}

/** Deleting is the next step for an object nobody could recognise, so it sits on the card. Two taps. */
function CardDelete({ name, onDelete }: { name: string; onDelete: () => void }) {
  const { t } = useI18n();
  const [confirming, setConfirming] = useState(false);
  const label = confirming ? t.detail.deleteConfirm : t.detail.delete;
  return (
    <button
      type="button"
      className="button button-danger card-delete"
      aria-label={`${label}: ${name}`}
      onClick={() => (confirming ? onDelete() : setConfirming(true))}
      onBlur={() => setConfirming(false)}
    >
      {label}
    </button>
  );
}

/** With `selection` the card is picked instead of opened. */
export function ItemCard({ item, selection, onDelete }: { item: Item; selection?: Selection; onDelete?: () => void }) {
  const { t, locale, language } = useI18n();
  const id = item.identification;
  const name = itemName(item, t.item.unnamed);
  const makes = [id?.brand, id?.model].filter(Boolean).join(' · ');
  const price = priceOf(item);
  const valuation = item.status === 'done' ? item.valuation : undefined;
  const extra = item.photos.length - 1;
  const who = decidedBy(item, t, locale);
  const closeup = needsCloseup(item);
  const focus = item.focus;
  const kind = kindLine(item, language);
  const setLine = setCardLine(item, t, locale);

  return (
    <article className={`card card-${verdictOf(item)}${selection?.selected ? ' is-selected' : ''}`} data-testid="item-card">
      <div className="thumb-box">
        <img className="thumb" src={item.thumbUrl} alt="" loading="lazy" width="96" height="96" />
        {extra > 0 && (
          <span className="photo-count">
            <span aria-hidden="true">+{extra}</span>
            <span className="visually-hidden">{t.item.photos(item.photos.length)}</span>
          </span>
        )}
      </div>
      <div className="card-head">
        <h2 className="card-title">
          {selection ? (
            <label className="card-select">
              <input type="checkbox" checked={selection.selected} disabled={selection.disabled} onChange={selection.toggle} aria-label={t.results.select(name)} />
              {name}
            </label>
          ) : (
            /* The link is stretched over the whole card. */
            <a href={`#/results/${encodeURIComponent(item.id)}`}>{name}</a>
          )}
        </h2>
        {makes && <p className="muted">{makes}</p>}
        {kind && <p className="card-kind">{kind}</p>}
        {focus && (
          <p className="card-origin muted">
            {t.item.fromPhoto(focus.fromPhoto, focus.ofTotal)}
            {id?.kind === undefined && focus.pieces > 1 && <strong> · {t.item.pieces(focus.pieces)}</strong>}
          </p>
        )}
        <div className="card-marks">
          <VerdictTag item={item} />
          <SetMark item={item} />
        </div>
        {needsCheck(item) && (
          <span className="hint">
            <CheckIcon />
            {t.item.checkNeeded}
          </span>
        )}
        {item.groupingNote && (
          <span className="hint">
            <CheckIcon />
            {t.item.checkGrouping}
          </span>
        )}
      </div>
      {valuation && (
        <dl className="facts">
          <div className="fact-main">
            <dt>{t.item.realistic}</dt>
            <dd>{price === undefined ? <span className="muted">{t.item.noPrice}</span> : formatPrice(price, locale)}</dd>
          </div>
          {price !== undefined && (
            <div>
              <dt>{t.item.highest}</dt>
              <dd>{formatPrice(valuation.maxPriceEur, locale)}</dd>
            </div>
          )}
          <div>
            <dt>{t.item.offers}</dt>
            <dd>{formatNumber(valuation.offerCount, locale)}</dd>
          </div>
          {price !== undefined && valuation.verdict === 'green' && (
            <div>
              <dt>{t.item.chance}</dt>
              <dd>{t.item.chanceLevel[valuation.saleChance]}</dd>
            </div>
          )}
        </dl>
      )}
      {setLine && <p className="card-note set-line">{setLine}</p>}
      {closeup ? (
        <>
          <p className="card-note">{t.closeup.card}</p>
          {onDelete && !selection && <CardDelete name={name} onDelete={onDelete} />}
        </>
      ) : (
        item.status === 'error' && item.error && <p className="card-note error-text">{item.error.message}</p>
      )}
      {id && (
        <p className="card-note muted">
          {t.item.sureness(formatPercent(id.confidence, locale))}
          {who && ` · ${who}`}
        </p>
      )}
    </article>
  );
}
