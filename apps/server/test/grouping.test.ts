import { describe, expect, it } from 'vitest';
import { checkGroups, GROUP_CHUNK, groupInChunks } from '../src/grouping.js';
import type { PhotoGroup } from '../src/skill.js';

const g = (...photos: number[]): PhotoGroup => ({ photos, certain: true });
const ids = (n: number) => Array.from({ length: n }, (_, i) => `p${i + 1}`);
const message = (e: unknown) => (e as Error).message;

describe('checkGroups', () => {
  it('sorts numbers and gives forgotten photos their own group', () => {
    expect(checkGroups([g(3, 1), g()], 4)).toEqual([g(1, 3), g(2), g(4)]);
  });
  it.each([
    ['an unknown number', [g(1, 5)]],
    ['zero', [g(0)]],
    ['a photo in two groups', [g(1, 2), g(2)]],
    ['a photo twice in one group', [g(1, 1)]],
  ])('refuses %s', (_name, groups) => {
    expect(() => checkGroups(groups, 4)).toThrow(expect.objectContaining({ code: 'provider_invalid_output' }));
  });
});

describe('groupInChunks', () => {
  it('keeps uncertain groups apart and says so', async () => {
    const result = await groupInChunks(ids(3), async () => [{ photos: [1, 2], certain: false }, g(3)], message);
    expect(result).toEqual([
      { ids: ['p1'], note: expect.stringContaining('1 other photo') },
      { ids: ['p2'], note: expect.stringContaining('1 other photo') },
      { ids: ['p3'] },
    ]);
  });

  it('decides an object at a chunk border in the next chunk only', async () => {
    const asked: string[][] = [];
    const result = await groupInChunks(ids(GROUP_CHUNK + 5), async (chunk) => {
      asked.push(chunk);
      const n = chunk.length;
      return asked.length === 1 ? [g(...Array.from({ length: n - 2 }, (_, i) => i + 1)), g(n - 1, n)] : [g(1, 2, 3)];
    }, message);
    expect(asked[1]).toEqual(['p19', 'p20', 'p21', 'p22', 'p23', 'p24', 'p25']);
    expect(result.map((r) => r.ids.length)).toEqual([18, 3, 1, 1, 1, 1]);
    expect(result[1]!.ids).toEqual(['p19', 'p20', 'p21']);
    expect(result.flatMap((r) => r.ids)).toEqual(ids(25));
  });

  it('ends even if every photo is said to be one object', async () => {
    const result = await groupInChunks(ids(100), async (c) => [g(...c.map((_, i) => i + 1))], message);
    expect(result.map((r) => r.ids.length)).toEqual([20, 20, 20, 20, 20]);
  });

  it('keeps earlier groups and separates the rest after an error', async () => {
    let calls = 0;
    const result = await groupInChunks(ids(22), async (c) => {
      if (++calls === 2) throw new Error('limit reached');
      return [g(1, 2), ...c.slice(2).map((_, i) => g(i + 3))];
    }, message);
    expect(result[0]).toEqual({ ids: ['p1', 'p2'] });
    expect(result.filter((r) => r.note).map((r) => r.ids)).toEqual([['p20'], ['p21'], ['p22']]);
    expect(result.at(-1)!.note).toContain('limit reached');
  });
});
