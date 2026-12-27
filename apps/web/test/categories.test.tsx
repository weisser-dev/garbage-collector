import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import type { Item } from '@gc/shared';
import { api, transport } from '../src/api';
import { ItemCard } from '../src/components/ItemCard';
import { groupByCategory, kindLine } from '../src/format';
import { LanguageContext } from '../src/i18n';
import type { ItemsState } from '../src/items/useItems';
import { manyItems, sampleItems } from '../src/mock/samples';
import { memoryStore, UploadQueue } from '../src/queue/queue';
import { Detail } from '../src/screens/Detail';
import { PAGE, Results, type ListView } from '../src/screens/Results';

const byId = (id: string) => sampleItems().find((i) => i.id === id)!;
const queue = new UploadQueue({ store: memoryStore(), fetch: (url, init) => transport.fetch(url, init) });
const english = (node: ReactNode) => <LanguageContext.Provider value="en">{node}</LanguageContext.Provider>;
const stateOf = (items: Item[]): ItemsState => ({ items, phase: 'ready', live: true, reload: vi.fn(), apply: vi.fn(), drop: vi.fn() });

function List({ state }: { state: ItemsState }) {
  const [view, setView] = useState<ListView>({ filter: 'all', setsOnly: false, category: 'all', limit: PAGE, sort: 'newest', minPrice: '' });
  return <Results state={state} view={view} onView={setView} queue={queue} />;
}
const cards = () => screen.queryAllByTestId('item-card').length;
const pick = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

beforeEach(() => void vi.spyOn(api, 'providers').mockResolvedValue([]));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('category helpers', () => {
  it('joins the fixed category with the free-text kind', () => {
    expect(kindLine(byId('green'), 'de')).toBe('Foto & Optik · Kamera');
    expect(kindLine(byId('controller'), 'de')).toBe('Gamepad');
    expect(kindLine({ ...byId('yellow'), identification: { ...byId('yellow').identification!, category: 'lamps' } }, 'en')).toBe('Lamps');
  });

  it('groups in display order with "none" last and sums only green and yellow', () => {
    const groups = groupByCategory([byId('controller'), byId('yellow'), byId('red'), byId('green')]);
    expect(groups.map((g) => [g.key, g.sum])).toEqual([
      ['photo-optics', 65],
      ['porcelain-ceramics', 0],
      ['lamps', 21],
      ['none', 0],
    ]);
  });
});

describe('result list by category', () => {
  const items = sampleItems();

  it('lists the occurring categories with counts and combines with the verdict filter', () => {
    render(english(<List state={stateOf(items)} />));
    const select = screen.getByLabelText('Category') as HTMLSelectElement;
    const options = [...select.options].map((o) => o.textContent);
    expect(options).toContain('Lamps (2)');
    expect(options).not.toContain('Books (0)');
    expect(options.at(-1)).toMatch(/^No category/);
    pick('Category', 'lamps');
    expect(cards()).toBe(2);
    fireEvent.click(screen.getByRole('button', { name: /^Borderline/ }));
    expect(cards()).toBe(1);
  });

  it('shows headers when grouped and switches the photo blocks off', () => {
    render(english(<List state={stateOf(manyItems(18))} />));
    expect(screen.getAllByText('9 items from one photo')).toHaveLength(2);
    pick('Sort by', 'category');
    expect(screen.queryByText('9 items from one photo')).toBeNull();
    const books = screen.getByRole('list', { name: 'Books' });
    expect(within(books).getAllByTestId('item-card').length).toBeGreaterThan(1);
    expect(screen.getByRole('heading', { name: /^Books \(\d+\)$/ })).toBeTruthy();
  });

  it('renders a page at a time, also when grouped, and starts over on a new filter', () => {
    render(english(<List state={stateOf(manyItems(200))} />));
    // Whole photo blocks of nine.
    expect(cards()).toBe(63);
    fireEvent.click(screen.getByRole('button', { name: /Show more \(137 left\)/ }));
    expect(cards()).toBe(126);
    pick('Sort by', 'category');
    expect(cards()).toBe(PAGE);
  });

  it('offers to assign missing categories and says how many it were', async () => {
    let answer!: (result: { assigned: number }) => void;
    const assign = vi.spyOn(api, 'assignCategories').mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const state = stateOf(items);
    render(english(<List state={state} />));
    const button = screen.getByRole('button', { name: /Assign categories/ }) as HTMLButtonElement;
    fireEvent.click(button);
    expect(button.disabled).toBe(true);
    await act(async () => answer({ assigned: 1 }));
    expect(assign).toHaveBeenCalledOnce();
    expect(screen.getByText('1 item assigned.')).toBeTruthy();
    expect(state.reload).toHaveBeenCalled();
  });

  it('is silent about assigning when everything has a category', () => {
    render(english(<List state={stateOf([byId('green')])} />));
    expect(screen.queryByRole('button', { name: /Assign categories/ })).toBeNull();
  });
});

describe('category on card and detail', () => {
  it('shows it and lets the user change it', async () => {
    render(english(<ItemCard item={byId('green')} />));
    expect(screen.getByText('Photo & optics · Kamera')).toBeTruthy();
    cleanup();
    const patch = vi.spyOn(api, 'patchItem').mockResolvedValue(byId('green'));
    render(english(<Detail id="green" state={stateOf([byId('green')])} queue={queue} />));
    expect(screen.getByText('Photo & optics · Kamera')).toBeTruthy();
    pick('Category', 'collectibles');
    await act(async () => void fireEvent.submit(screen.getByLabelText('Category').closest('form')!));
    expect(patch.mock.calls[0]![1].identification).toMatchObject({ categoryId: 'collectibles' });
  });
});
