import { describe, expect, it } from 'vitest';
import { languages } from '../src/i18n';

function shape(value: unknown, path = ''): string[] {
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).flatMap(([k, v]) => shape(v, path ? `${path}.${k}` : k));
  }
  return [`${path}:${typeof value}`];
}

describe('dictionaries', () => {
  it('have the same keys and kinds in every language', () => {
    const reference = shape(languages.de.messages).sort();
    for (const { messages } of Object.values(languages)) expect(shape(messages).sort()).toEqual(reference);
  });

  it('have no empty text', () => {
    const texts = (v: unknown): unknown[] => (v !== null && typeof v === 'object' ? Object.values(v).flatMap(texts) : [v]);
    for (const { messages } of Object.values(languages)) expect(texts(messages).filter((s) => s === '')).toEqual([]);
  });
});
