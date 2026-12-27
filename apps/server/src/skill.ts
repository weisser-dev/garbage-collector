import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Identification } from '@gc/shared';
import { z } from 'zod';
import { AppError } from './errors.js';

export type JsonSchema = Record<string, unknown>;

export interface Skill {
  /** Body of SKILL.md without the frontmatter: the identification prompt for every provider. */
  prompt: string;
  schema: JsonSchema;
  parse(raw: unknown): Identification;
}

/** Shape guaranteed by schema.json once a value passed the zod schema derived from it. */
interface RawIdentification extends Omit<Identification, 'brand' | 'model'> {
  brand: string | null;
  model: string | null;
}

const clip = (s: string, max: number) => s.replace(/\s+/g, ' ').trim().slice(0, max);

export function loadSkill(dir: string): Skill {
  const prompt = readFileSync(join(dir, 'SKILL.md'), 'utf8')
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')
    .trim();
  const schema = JSON.parse(readFileSync(join(dir, 'schema.json'), 'utf8')) as JsonSchema;
  const validator = z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);

  return {
    prompt,
    schema,
    parse(raw) {
      const result = validator.safeParse(raw);
      if (!result.success) {
        const issue = result.error.issues[0];
        throw new AppError(
          'provider_invalid_output',
          `The model returned an answer that does not match the schema (${issue?.path.join('.') || 'root'}: ${issue?.message})`,
          502,
        );
      }
      const v = result.data as unknown as RawIdentification;
      const name = clip(v.name, 120);
      if (!name) throw new AppError('provider_invalid_output', 'The model returned an empty name', 502);
      const queries = [...new Set(v.searchQueries.map((q) => clip(q, 80)).filter(Boolean))].slice(0, 3);
      const brand = v.brand ? clip(v.brand, 80) : '';
      const model = v.model ? clip(v.model, 80) : '';
      return {
        name,
        ...(brand && { brand }),
        ...(model && { model }),
        category: clip(v.category, 80),
        condition: v.condition,
        conditionNotes: { de: clip(v.conditionNotes.de, 400), en: clip(v.conditionNotes.en, 400) },
        summary: { de: clip(v.summary.de, 400), en: clip(v.summary.en, 400) },
        searchQueries: queries.length ? queries : [name],
        // Some models answer in percent; anything else out of range is clamped.
        confidence: Math.min(1, Math.max(0, v.confidence > 1 && v.confidence <= 100 ? v.confidence / 100 : v.confidence)),
      };
    },
  };
}
