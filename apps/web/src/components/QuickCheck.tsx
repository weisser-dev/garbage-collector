import { useState } from 'react';
import type { CheckAnswer, Item } from '@gc/shared';
import { api } from '../api';
import { useI18n } from '../i18n';
import { formatPrice, priceOf } from '../format';
import { checkSelection, explainValuation } from '../explain';
import { VerdictTag } from './VerdictTag';
import type { Run } from './run';

const answers: CheckAnswer[] = ['yes', 'no', 'unknown'];

/** The yes/no questions that move the price, and what the answers did to it. */
export function QuickCheck({ item, run, disabled }: { item: Item; run: Run; disabled: boolean }) {
  const { t, locale, language } = useI18n();
  const [saving, setSaving] = useState(false);
  const checks = item.identification?.checks ?? [];
  if (checks.length === 0) return null;
  const price = priceOf(item);

  const answer = async (checkId: string, value: CheckAnswer) => {
    if (disabled || item.checkAnswers[checkId] === value) return;
    setSaving(true);
    await run(() => api.patchItem(item.id, { checkAnswers: { [checkId]: value } }));
    setSaving(false);
  };

  return (
    <section className="panel quick-check">
      <h2>{t.check.title}</h2>
      <p className="muted">{t.check.lead}</p>
      {checks.map((check) => {
        const { value, fromPhoto } = checkSelection(item, check);
        return (
          <fieldset key={check.id} disabled={disabled}>
            <legend>
              {check.question[language]}
              {fromPhoto && <span className="seen">{t.check.seen}</span>}
            </legend>
            <div className="answers">
              {answers.map((option) => (
                <label key={option}>
                  {/* onClick, not onChange: tapping a pre-selected answer confirms it. */}
                  <input type="radio" name={`${item.id}-${check.id}`} checked={value === option} onChange={() => undefined} onClick={() => void answer(check.id, option)} />
                  <span>{t.check[option]}</span>
                </label>
              ))}
            </div>
          </fieldset>
        );
      })}
      <div aria-live="polite">
        {saving ? (
          <p className="muted">{t.check.updating}</p>
        ) : (
          item.status === 'done' && (
            <div className="check-result">
              <p className="check-price">
                <VerdictTag item={item} />
                <strong>{price === undefined ? t.item.noPrice : formatPrice(price, locale)}</strong>
              </p>
              {explainValuation(item, t, locale, language).map((line) => (
                <p key={line}>{line}</p>
              ))}
            </div>
          )
        )}
      </div>
    </section>
  );
}
