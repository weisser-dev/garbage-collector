import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { Item } from '@gc/shared';
import { api } from '../src/api';
import { ItemCard } from '../src/components/ItemCard';
import { ListingBlock } from '../src/components/Listing';
import { QuickCheck } from '../src/components/QuickCheck';
import { LanguageContext } from '../src/i18n';
import { sampleItems } from '../src/mock/samples';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const items = sampleItems();
const byId = (id: string) => items.find((i) => i.id === id)!;
const inEnglish = (node: ReactNode) => render(<LanguageContext.Provider value="en">{node}</LanguageContext.Provider>);
const show = (id: string) => inEnglish(<ItemCard item={byId(id)} />);
const run = async (action: () => Promise<unknown>) => {
  await action();
  return true;
};

describe('item card', () => {
  it.each([
    ['green', 'Worth it', '€65'],
    ['yellow', 'Borderline', '€21'],
    ['red', 'Not worth it', '€4'],
  ])('shows the %s verdict with text, icon and price', (id, label, price) => {
    show(id);
    expect(screen.getByText(label).querySelector('svg')).not.toBeNull();
    expect(screen.getByText(price)).toBeTruthy();
    // The sale chance only matters for things worth listing.
    expect(screen.queryByText('Sale chance') !== null).toBe(id === 'green');
    expect(screen.getByTestId('item-card').className).toContain(`card-${id}`);
    expect(screen.getByRole('link').getAttribute('href')).toBe(`#/results/${id}`);
  });

  it('shows the unknown verdict without inventing a price', () => {
    show('unknown');
    expect(screen.getByText('Unknown')).toBeTruthy();
    expect(screen.getByText('No price found')).toBeTruthy();
    expect(screen.queryByText('€0')).toBeNull();
  });

  it.each([
    ['pricing', 'Looking up prices …'],
    ['waiting', 'Not started yet'],
    ['grouping', 'Looking at the photos …'],
  ])('names the %s state', (id, label) => {
    show(id);
    expect(screen.getByText(label)).toBeTruthy();
  });

  it('shows the extra photo count, the pending check and the second opinion', () => {
    show('ipod');
    expect(screen.getByText('+3')).toBeTruthy();
    expect(screen.getByText('4 photos')).toBeTruthy();
    expect(screen.getByText('Check needed')).toBeTruthy();
    expect(screen.getByText(/Second opinion by sonnet after haiku was 62% sure/)).toBeTruthy();
  });
});

describe('quick check', () => {
  const group = (name: RegExp) => within(screen.getByRole('group', { name }));
  const radio = (name: RegExp, option: string) => group(name).getByRole('radio', { name: option }) as HTMLInputElement;

  it('pre-selects what the photo shows and sends the answer the user taps', () => {
    const patch = vi.spyOn(api, 'patchItem').mockResolvedValue(byId('ipod'));
    inEnglish(<QuickCheck item={byId('ipod')} run={run} disabled={false} />);
    expect(screen.getByText('seen in photo')).toBeTruthy();
    expect(radio(/Charging cable/, 'No').checked).toBe(true);
    expect(radio(/power on/, 'Yes').checked).toBe(false);
    expect(screen.getByText(/Minus 20% because/)).toBeTruthy();

    fireEvent.click(radio(/power on/, 'No'));
    expect(patch).toHaveBeenCalledWith('ipod', { checkAnswers: { 'powers-on': 'no' } });
  });

  it('lets a tap confirm the pre-selected answer', () => {
    const patch = vi.spyOn(api, 'patchItem').mockResolvedValue(byId('ipod'));
    inEnglish(<QuickCheck item={byId('ipod')} run={run} disabled={false} />);
    fireEvent.click(radio(/Charging cable/, 'No'));
    expect(patch).toHaveBeenCalledWith('ipod', { checkAnswers: { cable: 'no' } });
  });

  it('renders nothing without checks', () => {
    const { container } = inEnglish(<QuickCheck item={byId('green')} run={run} disabled={false} />);
    expect(container.innerHTML).toBe('');
  });
});

describe('listing block', () => {
  const item: Item = {
    ...byId('ipod'),
    listing: { title: 'iPod Classic 80 GB', description: 'Aus Nachlass.', priceEur: 45, edited: true, generatedBy: { provider: 'mock' }, createdAt: '2026-12-27T00:00:00Z' },
  };

  it('shows editable fields with a counter, saves edits and confirms before rewriting', () => {
    vi.spyOn(api, 'providers').mockResolvedValue([]);
    const patch = vi.spyOn(api, 'patchItem').mockResolvedValue(item);
    const rewrite = vi.fn();
    inEnglish(<ListingBlock item={item} run={run} onRewrite={rewrite} writing={false} />);
    expect(screen.getByText('18/65')).toBeTruthy();
    expect(screen.getByText(/You post the listing yourself/)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Open Kleinanzeigen/ }).getAttribute('href')).toBe('https://www.kleinanzeigen.de/p-anzeige-aufgeben-schritt2.html');
    expect(screen.getAllByRole('link', { name: /Download photo/ })).toHaveLength(4);
    expect(screen.queryByText('Clean up with Codex')).toBeNull();

    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'x'.repeat(70) } });
    expect(screen.getByText('70/65 too long')).toBeTruthy();
    fireEvent.click(screen.getByText('Save changes'));
    expect(patch).toHaveBeenCalledWith('ipod', { listing: { title: 'x'.repeat(70), description: 'Aus Nachlass.', priceEur: 45 } });

    fireEvent.click(screen.getByText('Write again'));
    expect(rewrite).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Overwrite your changes?'));
    expect(rewrite).toHaveBeenCalledOnce();
  });
});
