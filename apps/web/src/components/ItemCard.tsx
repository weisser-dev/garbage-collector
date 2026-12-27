import type { Item } from '@gc/shared';
import { useI18n } from '../i18n';
import { formatNumber, formatPercent, formatPrice, priceOf, verdictOf } from '../format';
import { VerdictTag } from './VerdictTag';

export function itemName(item: Item, fallback: string): string {
  return item.identification?.name || item.originalName || fallback;
}

export function ItemCard({ item }: { item: Item }) {
  const { t, locale } = useI18n();
  const id = item.identification;
  const name = itemName(item, t.item.unnamed);
  const makes = [id?.brand, id?.model].filter(Boolean).join(' · ');
  const price = priceOf(item);
  const valuation = item.status === 'done' ? item.valuation : undefined;

  return (
    <article className={`card card-${verdictOf(item)}`} data-testid="item-card">
      <img className="thumb" src={item.thumbUrl} alt="" loading="lazy" width="96" height="96" />
      <div className="card-head">
        <h2 className="card-title">
          {/* The link is stretched over the whole card. */}
          <a href={`#/results/${encodeURIComponent(item.id)}`}>{name}</a>
        </h2>
        {makes && <p className="muted">{makes}</p>}
        <VerdictTag item={item} />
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
          {price !== undefined && (
            <div>
              <dt>{t.item.chance}</dt>
              <dd>{t.item.chanceLevel[valuation.saleChance]}</dd>
            </div>
          )}
        </dl>
      )}
      {item.status === 'error' && item.error && <p className="card-note error-text">{item.error.message}</p>}
      {id && <p className="card-note muted">{t.item.sureness(formatPercent(id.confidence, locale))}</p>}
    </article>
  );
}
