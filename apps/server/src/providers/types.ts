import type { ProviderId, ProviderInfo, Settings } from '@gc/shared';
import type { JsonSchema } from '../skill.js';

/** One structured question to a model, with or without a photo. */
export interface JsonRequest {
  task: 'identify' | 'grouping' | 'objects' | 'look' | 'listing' | 'relevance' | 'categories';
  /** Trusted instructions. */
  system: string;
  /** User turn. May contain untrusted text (listing titles), clearly marked as data. */
  prompt: string;
  /** JPEGs made by this server, in the order the prompt refers to them ("Photo 1", "Photo 2", ...). */
  images?: Buffer[];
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
  /** Makes one picture from the given ones according to the prompt. Only providers that really can do it have this method. */
  editImage?(req: { images: Buffer[]; prompt: string; signal: AbortSignal; timeoutMs: number }): Promise<Buffer>;
}
