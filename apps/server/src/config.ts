import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** apps/server, both when running from src (tsx) and from dist. */
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export interface Config {
  port: number;
  host: string;
  dataDir: string;
  webDir: string;
  skillDir: string;
  /** Parallel provider calls for identification (and, separately, for the pricing step). */
  concurrency: number;
  /** Time limit for one provider call. */
  aiTimeoutMs: number;
  version: string;
  env: NodeJS.ProcessEnv;
}

function positiveInt(value: string | undefined, fallback: number, max: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? Math.min(n, max) : fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const pkg = JSON.parse(readFileSync(resolve(packageRoot, 'package.json'), 'utf8')) as { version: string };
  return {
    port: positiveInt(env.PORT, 8787, 65535),
    host: env.HOST || '0.0.0.0',
    dataDir: resolve(env.GC_DATA_DIR || './data'),
    webDir: resolve(env.GC_WEB_DIR || resolve(packageRoot, '../web/dist')),
    skillDir: resolve(env.GC_SKILL_DIR || resolve(packageRoot, '../../skills/appraise-item')),
    concurrency: positiveInt(env.GC_CONCURRENCY, 2, 16),
    aiTimeoutMs: positiveInt(env.GC_AI_TIMEOUT_MS, 120_000, 900_000),
    version: pkg.version,
    env,
  };
}
