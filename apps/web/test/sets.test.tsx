import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import type { Item, ProviderInfo, SetComparison } from '@gc/shared';
import { api, HttpError, transport } from '../src/api';
import { ItemCard } from '../src/components/ItemCard';
import { setCardLine, setConclusion } from '../src/explain';
import { languages, LanguageContext } from '../src/i18n';
import type { ItemsState } from '../src/items/useItems';
import { compareSet, sampleItems, setItems } from '../src/mock/samples';
import { memoryStore, UploadQueue } from '../src/queue/queue';
import { Detail } from '../src/screens/Detail';

const [glasses, cups] = setItems() as [Item, Item];
const mug = sampleItems().find((i) => i.id === 'red')!;
const { messages: de, locale } = languages.de;
const plain = (text: string | undefined) => text?.replace(/\s/g, ' ');
const comparison = (item: Item) => item.valuation!.setComparison!;

describe('comparison sentences', () => {
  it('writes the card line for both outcomes', () => {
    expect(plain(setCardLine(glasses, de, locale))).toBe('Einzeln mehr: 6 × 5 € = 30 € statt 14 €');
    expect(plain(setCardLine(cups, de, locale))).toBe('Als Set mehr: 14 € statt 6 × 1 € = 6 €');
  });

  it('keeps the card quiet when neither way clearly wins, and while the item is busy', () => {
    for (const better of ['similar', 'unknown'] as const) {
      const item = { ...glasses, valuation: { ...glasses.valuation!, setComparison: { ...comparison(glasses), better } } };
      expect(setCardLine(item, de, locale)).toBeUndefined();
    }
    expect(setCardLine({ ...glasses, status: 'pricing' }, de, locale)).toBeUndefined();
    expect(setCardLine(mug, de, locale)).toBeUndefined();
  });

  it('has one plain sentence for every conclusion', () => {
    const say = (patch: Partial<SetComparison>) => plain(setConclusion({ ...comparison(glasses), ...patch }, de, locale));
    expect(say({ better: 'pieces' })).toBe('Verkaufe die Teile einzeln: 6 × 5 € = 30 €, als Set nur 14 €.');
    expect(say({ better: 'set' })).toMatch(/^Verkaufe es als Set/);
    expect(say({ better: 'similar' })).toMatch(/^Kaum ein Unterschied/);
    expect(say({ better: 'unknown' })).toMatch(/ganze Set/);
    expect(say({ better: 'unknown', piecePriceEur: undefined, piecesTotalEur: undefined })).toBe(de.set.unknownPieces);
  });

  it('matches the threshold of the contract in the mock', () => {
    expect(compareSet(28, 6, glasses.pieceSources!).better).toBe('similar');
    expect(compareSet(14, 6, []).better).toBe('unknown');
  });
});

const english = (node: ReactNode) => <LanguageContext.Provider value="en">{node}</LanguageContext.Provider>;
const providers = (edit: boolean): ProviderInfo[] => [{ id: 'codex-cli', available: true, supportsVision: true, supportsImageEdit: edit }];

beforeEach(() => void vi.spyOn(api, 'providers').mockResolvedValue(providers(true)));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('card marker', () => {
  it('tells sets and single pieces apart', () => {
    render(english(<ItemCard item={glasses} />));
    expect(screen.getByText('Set · 6 pieces')).toBeTruthy();
    expect(screen.getByText(/More one by one/)).toBeTruthy();
    cleanup();
    render(english(<ItemCard item={mug} />));
    expect(screen.getByText('Single piece')).toBeTruthy();
    expect(screen.queryByText(/Set ·/)).toBeNull();
  });
});

const queue = new UploadQueue({ store: memoryStore(), fetch: (url, init) => transport.fetch(url, init) });

/** The detail screen with a list that takes over what the server answers. */
function Screen({ start }: { start: Item }) {
  const [items, setItemList] = useState([start]);
  const state: ItemsState = { items, phase: 'ready', live: true, reload: vi.fn(), apply: (next) => setItemList(next), drop: vi.fn() };
  return <Detail id={start.id} state={state} queue={queue} />;
}
const open = async (start: Item) => {
  await act(async () => void render(english(<Screen start={start} />)));
};
const button = () => screen.getByRole('button', { name: 'Generate picture' }) as HTMLButtonElement;
const drawn = { id: 's1', imageUrl: '/media/s1.png', thumbUrl: '/media/s1t.png', generatedBy: { provider: 'codex-cli' as const }, createdAt: '2026-12-27T00:00:00Z' };

describe('set block in the detail', () => {
  it('compares both ways and lets single-piece offers be ignored', async () => {
    const patch = vi.spyOn(api, 'patchItem').mockResolvedValue(glasses);
    await open(glasses);
    expect(screen.getByRole('heading', { name: 'Sell as a set or one by one?' })).toBeTruthy();
    expect(screen.getByText('Offers for the whole set')).toBeTruthy();
    expect(screen.getByText('Piece price from 2 offers for one piece.')).toBeTruthy();
    expect(screen.getByText(/6 listings and 6 parcels/)).toBeTruthy();
    expect(screen.getByText(/One piece alone is below/)).toBeTruthy();
    const offer = glasses.pieceSources![0]!.comparables[0]!;
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: `Ignore: ${offer.title}` })));
    expect(patch).toHaveBeenCalledWith('glasses', { comparableOverrides: [{ url: offer.url, relevant: false }] });
  });

  it('is absent for a single piece', async () => {
    await open(mug);
    expect(screen.queryByText('Sell as a set or one by one?')).toBeNull();
  });

  it('lets the user correct set or single and the number of pieces', async () => {
    const patch = vi.spyOn(api, 'patchItem').mockResolvedValue(mug);
    await open(mug);
    fireEvent.click(screen.getByRole('radio', { name: 'Set' }));
    const save = () => fireEvent.submit(screen.getByLabelText('Number of pieces').closest('form')!);
    save();
    expect(screen.getByText(/2 to 999 pieces/)).toBeTruthy();
    expect(patch).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Number of pieces'), { target: { value: '4' } });
    await act(async () => void save());
    expect(patch.mock.calls[0]![1].identification).toMatchObject({ kind: 'set', pieces: 4 });
  });
});

describe('generated sales picture', () => {
  it('shows progress, then the picture with its warning, and deletes after a second tap', async () => {
    let answer!: (item: Item) => void;
    const create = vi.spyOn(api, 'createSalesImage').mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const remove = vi.spyOn(api, 'deleteSalesImage').mockResolvedValue({ ...mug, salesImages: [] });
    await open(mug);
    fireEvent.click(button());
    expect(create).toHaveBeenCalledWith('red');
    expect(button().disabled).toBe(true);
    expect(screen.getByText(/up to five minutes/)).toBeTruthy();
    // The rest of the page stays usable.
    expect((screen.getByRole('button', { name: 'Create listing' }) as HTMLButtonElement).disabled).toBe(false);

    await act(async () => answer({ ...mug, salesImages: [drawn] }));
    expect(button().disabled).toBe(false);
    expect(screen.getByRole('heading', { name: 'AI pictures' })).toBeTruthy();
    expect(screen.getByText(/drawn picture, not a photo/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Download: AI picture 1' }).getAttribute('href')).toBe('/media/s1.png?download=1');

    fireEvent.click(screen.getByRole('button', { name: 'Delete: AI picture 1' }));
    expect(remove).not.toHaveBeenCalled();
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Really delete?: AI picture 1' })));
    expect(remove).toHaveBeenCalledWith('red', 's1');
    expect(screen.queryByText('AI pictures')).toBeNull();
  });

  it('keeps the pending state when the screen is left and opened again', async () => {
    let answer!: (item: Item) => void;
    const create = vi.spyOn(api, 'createSalesImage').mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const item = { ...mug, id: 'again' };
    await open(item);
    fireEvent.click(button());
    cleanup();
    await open(item);
    expect(button().disabled).toBe(true);
    expect(create).toHaveBeenCalledOnce();
    await act(async () => answer(item));
  });

  it('explains why it is off without an image model', async () => {
    vi.mocked(api.providers).mockResolvedValue(providers(false));
    await open(mug);
    expect(button().disabled).toBe(true);
    expect(screen.getByText(/no configured service can create pictures/)).toBeTruthy();
  });

  it.each([
    ['image_model_unavailable', 'no', /no configured service/, true],
    ['sales_image_limit', 'At most 6 pictures.', /At most 6 pictures/, false],
  ])('handles 409 %s', async (code, message, shown, disabled) => {
    vi.spyOn(api, 'createSalesImage').mockRejectedValue(new HttpError(409, message, code));
    await open({ ...mug, id: code });
    await act(async () => void fireEvent.click(button()));
    expect(screen.getByText(shown)).toBeTruthy();
    expect(button().disabled).toBe(disabled);
  });

  it('works end to end against the mock server', async () => {
    vi.mocked(api.providers).mockRestore();
    const { installMock } = await import('../src/mock');
    const real = { ...transport };
    installMock();
    vi.useFakeTimers();
    try {
      const made = api.createSalesImage('glasses');
      await vi.advanceTimersByTimeAsync(3100);
      const item = await made;
      expect(item.salesImages).toHaveLength(1);
      expect((await api.deleteSalesImage('glasses', item.salesImages![0]!.id)).salesImages).toEqual([]);
      const patched = await api.patchItem('glasses', { comparableOverrides: [{ url: glasses.pieceSources![0]!.comparables[0]!.url, relevant: false }] });
      expect(patched.valuation!.setComparison!.piecePriceEur).toBe(7);
      expect((await api.patchItem('glasses', { identification: { kind: 'single', pieces: 1 } })).valuation!.setComparison).toBeUndefined();
    } finally {
      vi.useRealTimers();
      Object.assign(transport, real);
    }
  });
});
