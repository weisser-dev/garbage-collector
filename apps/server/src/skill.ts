import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ConditionCheck, Identification } from '@gc/shared';
import { z } from 'zod';
import { AppError } from './errors.js';
import { type FoundObjects, normaliseObjects } from './objects.js';

export type JsonSchema = Record<string, unknown>;

/** Checks a model answer against a JSON schema and throws provider_invalid_output with the first problem. */
export function schemaValidator<T>(schema: JsonSchema): (raw: unknown) => T {
  const validator = z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
  return (raw) => {
    const result = validator.safeParse(raw);
    if (result.success) return result.data as T;
    const issue = result.error.issues[0];
    throw new AppError(
      'provider_invalid_output',
      `The model returned an answer that does not match the schema (${issue?.path.join('.') || 'root'}: ${issue?.message})`,
      502,
    );
  };
}

/** A folder in skills/: SKILL.md is the prompt for every provider, schema.json the answer format. */
export interface Skill<T = unknown> {
  prompt: string;
  schema: JsonSchema;
  parse(raw: unknown): T;
}

function loadSkill<Raw, T>(skillsDir: string, name: string, normalise: (raw: Raw) => T): Skill<T> {
  const prompt = readFileSync(join(skillsDir, name, 'SKILL.md'), 'utf8')
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')
    .trim();
  const schema = JSON.parse(readFileSync(join(skillsDir, name, 'schema.json'), 'utf8')) as JsonSchema;
  const validate = schemaValidator<Raw>(schema);
  return { prompt, schema, parse: (raw) => normalise(validate(raw)) };
}

export interface PhotoGroup {
  /** Photo numbers as sent to the model, starting at 1. */
  photos: number[];
  certain: boolean;
}

export interface ListingText {
  title: string;
  description: string;
}

export interface Skills {
  appraise: Skill<Identification>;
  group: Skill<PhotoGroup[]>;
  objects: Skill<FoundObjects>;
  listing: Skill<ListingText>;
}

export function loadSkills(dir: string): Skills {
  return {
    appraise: loadSkill(dir, 'appraise-item', normaliseIdentification),
    group: loadSkill(dir, 'group-photos', (raw: { groups: PhotoGroup[] }) => raw.groups),
    objects: loadSkill(dir, 'find-objects', normaliseObjects),
    listing: loadSkill(dir, 'write-listing', (raw: ListingText) => ({
      title: clip(raw.title, 500),
      description: raw.description.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim(),
    })),
  };
}

const clip = (s: string, max: number) => s.replace(/\s+/g, ' ').trim().slice(0, max);

interface RawCheck {
  id: string;
  question: { de: string; en: string };
  ifNo: ConditionCheck['ifNo'];
  discountPct: number | null;
  seenInPhotos: 'yes' | 'no' | null;
}

/** Shape guaranteed by appraise-item/schema.json. */
interface RawIdentification extends Omit<Identification, 'brand' | 'model' | 'checks'> {
  brand: string | null;
  model: string | null;
  checks: RawCheck[];
}

export const MAX_CHECKS = 4;
/** Used when the model marks a check as a discount but gives no percentage. */
const DEFAULT_DISCOUNT_PCT = 20;

export function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 40)
    .replace(/^-+|-+$/g, '');
}

function normaliseChecks(raw: RawCheck[]): ConditionCheck[] {
  const checks = new Map<string, ConditionCheck>();
  for (const c of raw) {
    const id = slug(c.id);
    const question = { de: clip(c.question.de, 160), en: clip(c.question.en, 160) };
    if (!id || checks.has(id) || !question.de || !question.en || checks.size === MAX_CHECKS) continue;
    checks.set(id, {
      id,
      question,
      ifNo: c.ifNo,
      ...(c.ifNo === 'discount' && {
        discountPct: Math.min(90, Math.max(1, Math.round(c.discountPct ?? DEFAULT_DISCOUNT_PCT))),
      }),
      ...(c.seenInPhotos && { seenInPhotos: c.seenInPhotos }),
    });
  }
  return [...checks.values()];
}

function normaliseIdentification(v: RawIdentification): Identification {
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
    checks: normaliseChecks(v.checks),
  };
}
