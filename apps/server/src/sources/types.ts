import type { Settings, SourceId, SourceInfo, SourceResult } from '@gc/shared';

export interface PriceSource {
  id: SourceId;
  info(settings: Settings): SourceInfo;
  /** Never throws: every failure is reported through SourceResult.status and message. */
  search(queries: string[], settings: Settings, signal: AbortSignal): Promise<SourceResult>;
}
