import type { ProviderId, ProviderInfo, Settings } from '@gc/shared';
import type { JsonSchema } from '../skill.js';

/** One structured question to a model, with or without a photo. */
export interface JsonRequest {
  task: 'identify' | 'relevance';
  /** Trusted instructions. */
  system: string;
  /** User turn. May contain untrusted text (listing titles), clearly marked as data. */
  prompt: string;
  /** Absolute path of a normalised JPEG written by this server. */
  imagePath?: string;
  schema: JsonSchema;
  model?: string;
  settings: Settings;
  signal: AbortSignal;
  timeoutMs: number;
}

export interface Provider {
  id: ProviderId;
  supportsVision: boolean;
  defaultModel?: string;
  availability(settings: Settings): Promise<Pick<ProviderInfo, 'available' | 'detail'>>;
  /** Returns the parsed but not yet validated JSON answer. */
  runJson(req: JsonRequest): Promise<unknown>;
}
