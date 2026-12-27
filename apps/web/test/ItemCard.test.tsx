import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { ItemCard } from '../src/components/ItemCard';
import { LanguageContext } from '../src/i18n';
import { sampleItems } from '../src/mock/samples';

afterEach(cleanup);

const items = sampleItems();
const show = (id: string) =>
  render(
    <LanguageContext.Provider value="en">
      <ItemCard item={items.find((i) => i.id === id)!} />
    </LanguageContext.Provider>,
  );

describe('item card', () => {
  it.each([
    ['green', 'Worth it', '€65', 'high'],
    ['yellow', 'Borderline', '€21', 'medium'],
    ['red', 'Not worth it', '€4', 'low'],
  ])('shows the %s verdict with text, icon, price and chance', (id, label, price, chance) => {
    show(id);
    const tag = screen.getByText(label);
    expect(tag.querySelector('svg')).not.toBeNull();
    expect(screen.getByText(price)).toBeTruthy();
    expect(screen.getByText(chance)).toBeTruthy();
    expect(screen.getByTestId('item-card').className).toContain(`card-${id}`);
    expect(screen.getByRole('link').getAttribute('href')).toBe(`#/results/${id}`);
  });

  it('shows the unknown verdict without inventing a price', () => {
    show('unknown');
    expect(screen.getByText('Unknown')).toBeTruthy();
    expect(screen.getByText('No price found')).toBeTruthy();
    expect(screen.queryByText('€0')).toBeNull();
  });

  it('shows progress while processing', () => {
    show('pricing');
    expect(screen.getByText('Looking up prices …')).toBeTruthy();
  });
});
