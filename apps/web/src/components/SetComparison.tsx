import type { Item } from '@gc/shared';
import { useI18n } from '../i18n';
import { formatNumber, formatPrice, isBusy, priceOf } from '../format';
import { comparisonOf, setConclusion } from '../explain';

/** "Sell as a set or piece by piece?" for items that are sets. */
export function SetComparisonBlock({ item }: { item: Item }) {
  const { t, locale } = useI18n();
  const c = comparisonOf(item);
  const splittable = (item.identification?.pieceSearchQueries?.length ?? 0) > 0;
  const setPrice = priceOf(item);
  const piecePrice = c?.piecePriceEur;

  return (
    <section className="panel set-compare" aria-labelledby="set-heading">
      <h2 id="set-heading">{t.set.question}</h2>
      {c ? (
        <>
          <dl className="set-prices">
            <div className={c.better === 'set' ? 'is-better' : ''}>
              <dt>{t.set.asSet}</dt>
              <dd>{setPrice === undefined ? <span className="muted">{t.item.noPrice}</span> : formatPrice(setPrice, locale)}</dd>
            </div>
            <div className={c.better === 'pieces' ? 'is-better' : ''}>
              <dt>{t.set.asPieces}</dt>
              <dd>
                {piecePrice === undefined || c.piecesTotalEur === undefined ? (
                  <span className="muted">{t.item.noPrice}</span>
                ) : (
                  <>
                    <span className="set-math">
                      {formatNumber(c.pieces, locale)} × {formatPrice(piecePrice, locale)} ={' '}
                    </span>
                    {formatPrice(c.piecesTotalEur, locale)}
                  </>
                )}
              </dd>
            </div>
          </dl>
          <p className="muted">{t.set.basis(c.pieceComparableCount)}</p>
          <p className="set-conclusion">{setPrice === undefined ? t.set.unknownSet : setConclusion(c, t, locale)}</p>
          <ul className="set-notes muted">
            <li>{t.set.askingPrices}</li>
            {piecePrice !== undefined && <li>{t.set.effort(c.pieces)}</li>}
            {c.pieceBelowThreshold && <li className="set-warning">{t.set.belowThreshold}</li>}
          </ul>
        </>
      ) : (
        <p>{!splittable ? t.set.together : isBusy(item) || item.status === 'waiting' ? t.set.pending : t.set.notCompared}</p>
      )}
    </section>
  );
}
