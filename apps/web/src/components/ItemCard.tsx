import type { Item } from '@gc/shared';
import { useI18n } from '../i18n';
import { formatNumber, formatPercent, formatPrice, priceOf, verdictOf } from '../format';
import { decidedBy, needsCheck } from '../explain';
import { CheckIcon } from './Icons';
import { VerdictTag } from './VerdictTag';

export function itemName(item: Item, fallback: string): string {
  return item.identification?.name || item.originalName || fallback;
}

export interface Selection {
  selected: boolean;
  disabled: boolean;
  toggle: () => void;
}

/** With `selection` the card is picked instead of opened. */
export function ItemCard({ item, selection }: { item: Item; selection?: Selection }) {
  const { t, locale } = useI18n();
  const id = item.identification;
  const name = itemName(item, t.item.unnamed);
  const makes = [id?.brand, id?.model].filter(Boolean).join(' · ');
  const price = priceOf(item);
  const valuation = item.status === 'done' ? item.valuation : undefined;
  const extra = item.photos.length - 1;
  const who = decidedBy(item, t, locale);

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
        <VerdictTag item={item} />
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
      {item.status === 'error' && item.error && <p className="card-note error-text">{item.error.message}</p>}
      {id && (
        <p className="card-note muted">
          {t.item.sureness(formatPercent(id.confidence, locale))}
          {who && ` · ${who}`}
        </p>
      )}
    </article>
  );
}
