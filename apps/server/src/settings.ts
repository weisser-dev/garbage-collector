import { DEFAULT_SETTINGS, type Settings } from '@gc/shared';
import { z } from 'zod';
import type { Store } from './db.js';
import { AppError } from './errors.js';

/** Lowest delay between two Kleinanzeigen requests that can be configured. */
export const MIN_CRAWL_DELAY_MS = 2000;

const httpUrl = z
  .string()
  .max(300)
  .refine((v) => /^https?:\/\//i.test(v) && URL.canParse(v), 'must be an http(s) URL');

const providerChoice = z.object({
  provider: z.enum(['claude-cli', 'codex-cli', 'ollama', 'anthropic-api', 'openai-compatible', 'mock']),
  // Passed to CLIs as an argument, so it must never look like a flag.
  model: z
    .string()
    .trim()
    .regex(/^(?:[A-Za-z0-9][A-Za-z0-9._:/@-]{0,99})?$/, 'invalid model name')
    .optional(),
});

const settingsSchema = z.object({
  language: z.enum(['de', 'en']),
  thresholdEur: z.number().min(0).max(1_000_000),
  shippingPaidBy: z.enum(['buyer', 'seller']),
  shippingEur: z.number().min(0).max(10_000),
  yellowBandPct: z.number().min(0).max(100),
  undercutEur: z.number().min(0).max(10_000),
  filterOutliers: z.boolean(),
  outlierMedianFraction: z.number().min(0).max(1),
  ai: z.object({
    identify: providerChoice,
    escalation: z.object({ enabled: z.boolean(), belowConfidence: z.number().min(0).max(1), to: providerChoice }),
    grouping: providerChoice,
    objects: providerChoice,
    maxObjectsPerPhoto: z.number().int().min(2).max(60),
    text: providerChoice,
    relevance: providerChoice,
    ollamaUrl: httpUrl,
    openaiBaseUrl: httpUrl,
  }),
  sources: z.object({
    kleinanzeigen: z.object({
      enabled: z.boolean(),
      minDelayMs: z.number().int().min(MIN_CRAWL_DELAY_MS).max(600_000),
      cacheHours: z.number().min(1).max(24 * 30),
    }),
    ebay: z.object({ enabled: z.boolean(), marketplace: z.string().regex(/^EBAY_[A-Z]{2,6}$/) }),
  }),
});

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Only keys that exist in the target or are optional there survive the schema afterwards. */
function deepMerge(base: unknown, patch: unknown): unknown {
  if (patch === undefined) return base;
  if (!isObject(base) || !isObject(patch)) return patch;
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (key === '__proto__') continue;
    out[key] = deepMerge(base[key], value);
  }
  // Switching the provider without naming a model must not keep the other provider's model. "" means "provider
  // default" and, unlike a missing value, survives being merged over DEFAULT_SETTINGS after a restart.
  if ('provider' in patch && !('model' in patch) && patch.provider !== base.provider) out.model = '';
  return out;
}

export class SettingsStore {
  private current: Settings;

  constructor(private readonly store: Store) {
    const parsed = settingsSchema.safeParse(deepMerge(DEFAULT_SETTINGS, store.getKv('settings')));
    this.current = parsed.success ? parsed.data : DEFAULT_SETTINGS;
  }

  get(): Settings {
    return this.current;
  }

  update(patch: unknown): Settings {
    if (!isObject(patch)) throw new AppError('invalid_settings', 'Body must be a JSON object');
    const parsed = settingsSchema.safeParse(deepMerge(this.current, patch));
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new AppError('invalid_settings', `${issue?.path.join('.') || 'settings'}: ${issue?.message ?? 'invalid'}`);
    }
    this.current = parsed.data;
    this.store.setKv('settings', this.current);
    return this.current;
  }
}
