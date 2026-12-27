import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { Item } from '@gc/shared';
import { api, transport } from '../src/api';
import { ItemCard } from '../src/components/ItemCard';
import { groupByPhoto } from '../src/format';
import { LanguageContext } from '../src/i18n';
import type { ItemsState } from '../src/items/useItems';
import { objectItems, sampleItems, sampleOverview } from '../src/mock/samples';
import { memoryStore, UploadQueue } from '../src/queue/queue';
import { Detail } from '../src/screens/Detail';

// The detail screen asks which services exist; there is no server here.
beforeEach(() => void vi.spyOn(api, 'providers').mockResolvedValue([]));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.location.hash = '';
});

const shelf = objectItems(sampleOverview);
const [book, , cups, unread] = shelf as [Item, Item, Item, Item];
const mug = sampleItems().find((i) => i.id === 'red')!;
const queue = new UploadQueue({ store: memoryStore(), fetch: (url, init) => transport.fetch(url, init) });
const english = (node: ReactNode) => <LanguageContext.Provider value="en">{node}</LanguageContext.Provider>;
const stateOf = (items: Item[]): ItemsState => ({ items, phase: 'ready', live: true, reload: vi.fn(), apply: vi.fn(), drop: vi.fn() });
const detail = (id: string, state: ItemsState) => english(<Detail id={id} state={state} queue={queue} />);

describe('grouping the list', () => {
  it('keeps the items of one photo together, at the place of the first', () => {
    const [a, b] = sampleItems() as [Item, Item];
    const list = groupByPhoto([a, book, b, cups]);
    expect(list).toEqual([a, { groupId: 'shelf', items: [book, cups] }, b]);
  });

  it('lists a lone member like any other item', () => {
    expect(groupByPhoto([book, mug])).toEqual([book, mug]);
  });
});

describe('card of a found object', () => {
  it('says which photo it comes from and how many pieces it has', () => {
    render(english(<ItemCard item={cups} />));
    expect(screen.getByText(/from photo IMG_regal.jpg · one of 4/)).toBeTruthy();
    expect(screen.getByText(/6 pieces/)).toBeTruthy();
  });

  it('shows needs_closeup calmly and deletes after a second tap', () => {
    const remove = vi.fn();
    const { container } = render(english(<ItemCard item={unread} onDelete={remove} />));
    expect(screen.getByRole('link').textContent).toBe(unread.focus!.label);
    expect(screen.getByText('Not recognised')).toBeTruthy();
    expect(screen.queryByText('Failed')).toBeNull();
    expect(container.querySelector('.error-text')).toBeNull();
    fireEvent.click(screen.getByRole('button'));
    expect(remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button'));
    expect(remove).toHaveBeenCalledOnce();
  });
});

describe('detail', () => {
  it('shows where a found object is, and offers no further search or split', () => {
    render(detail(book.id, stateOf(shelf)));
    expect(screen.getByText(/2nd spine from the left/)).toBeTruthy();
    expect(screen.getByText(/The second photo is the overview/)).toBeTruthy();
    expect(screen.queryByText('This photo shows several things')).toBeNull();
    expect(screen.queryByText('This photo is a different thing')).toBeNull();
  });

  it('explains needs_closeup and offers delete instead of a listing', () => {
    render(detail(unread.id, stateOf(shelf)));
    expect(screen.getByText(/could not be recognised/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Delete' })).toBeTruthy();
    expect(screen.queryByText('Create listing')).toBeNull();
    expect(screen.queryByText('Prices found')).toBeNull();
  });

  it('keeps showing progress while the item is replaced, then goes to the list', async () => {
    let answer!: (items: Item[]) => void;
    const find = vi.spyOn(api, 'findObjects').mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const lookup = vi.spyOn(api, 'item').mockReturnValue(new Promise(() => undefined));
    const state = stateOf([mug]);
    const view = render(detail(mug.id, state));
    fireEvent.click(screen.getByText('This photo shows several things'));
    expect(find).toHaveBeenCalledWith('red');
    view.rerender(detail(mug.id, { ...state, items: [] }));
    expect(screen.getByRole('status').textContent).toContain('up to two minutes');
    expect(lookup).not.toHaveBeenCalled();
    await act(async () => answer(shelf));
    expect(state.apply).toHaveBeenCalledWith(shelf);
    expect(state.drop).toHaveBeenCalledWith('red');
    expect(window.location.hash).toBe('#/results');
  });

  it('says so when only one object was found', async () => {
    vi.spyOn(api, 'findObjects').mockResolvedValue([mug]);
    const state = stateOf([mug]);
    render(detail(mug.id, state));
    await act(async () => void fireEvent.click(screen.getByText('This photo shows several things')));
    expect(screen.getByText(/Only one object was found/)).toBeTruthy();
    expect(state.drop).not.toHaveBeenCalled();
    expect(window.location.hash).toBe('');
  });

  it('says that an open item was replaced when it disappears', async () => {
    vi.spyOn(api, 'item').mockRejectedValue(new (await import('../src/api')).HttpError(404, 'Item not found'));
    const state = stateOf([mug]);
    const view = render(detail(mug.id, state));
    await act(async () => view.rerender(detail(mug.id, { ...state, items: [] })));
    expect(screen.getByText(/it was replaced/)).toBeTruthy();
  });
});
