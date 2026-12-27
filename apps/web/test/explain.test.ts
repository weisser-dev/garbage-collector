import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '@gc/shared';
import { checkSelection, decidedBy, downloadUrl, explainValuation, listingText, needsCheck, thresholdOf } from '../src/explain';
import { languages } from '../src/i18n';
import { sampleItems } from '../src/mock/samples';

const items = sampleItems();
const byId = (id: string) => items.find((i) => i.id === id)!;
const { messages: en, locale } = languages.en;
const ipod = byId('ipod');
const [powers, cable] = ipod.identification!.checks;

describe('quick check selection', () => {
  it('shows what the photo shows until the user answers', () => {
    expect(checkSelection(ipod, cable!)).toEqual({ value: 'no', fromPhoto: true });
    expect(checkSelection({ ...ipod, checkAnswers: { cable: 'yes' } }, cable!)).toEqual({ value: 'yes', fromPhoto: false });
    expect(checkSelection(ipod, powers!)).toEqual({ value: undefined, fromPhoto: false });
  });

  it('asks for a check only when the item would otherwise be worth it', () => {
    expect(needsCheck(ipod)).toBe(true);
    expect(needsCheck({ ...ipod, valuation: { ...ipod.valuation!, verdict: 'red' } })).toBe(false);
    expect(needsCheck(byId('green'))).toBe(false);
  });
});

describe('price explanation', () => {
  it('names the discount with its question and what is still untested', () => {
    expect(explainValuation(ipod, en, locale, 'en')).toEqual([
      'Minus 20% because “Charging cable included?” is answered no.',
      'Without discounts it would be €59.',
      'The price assumes it works. Not checked yet: Does it power on?',
    ]);
  });

  it('says when an item is priced as defective and only estimated', () => {
    expect(explainValuation(byId('controller'), en, locale, 'en')).toEqual(['Priced as defective.', 'Estimated, no defective offers found.']);
  });

  it('is silent for a plain valuation', () => {
    expect(explainValuation(byId('green'), en, locale, 'en')).toEqual([]);
  });
});

describe('model and listing helpers', () => {
  it('tells which model decided, including the second opinion', () => {
    expect(decidedBy(ipod, en, locale)).toBe('Second opinion by sonnet after haiku was 62% sure');
    expect(decidedBy(byId('green'), en, locale)).toBe('Decided by haiku');
    expect(decidedBy(byId('queued'), en, locale)).toBeUndefined();
  });

  it('adds shipping to the threshold only when the seller pays', () => {
    expect(thresholdOf(DEFAULT_SETTINGS)).toBe(20);
    expect(thresholdOf({ ...DEFAULT_SETTINGS, shippingPaidBy: 'seller' })).toBe(25);
  });

  it('builds the clipboard text and download links', () => {
    expect(listingText({ title: 'T', description: 'D', priceEur: 45 }).replace(/\s/g, ' ')).toBe('T  D  Preis: 45 €');
    expect(downloadUrl('/media/a.jpg')).toBe('/media/a.jpg?download=1');
  });
});
