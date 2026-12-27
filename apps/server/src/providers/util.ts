import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { AppError, errorMessage } from '../errors.js';
import type { JsonSchema } from '../skill.js';

export function findBinary(name: string, env: NodeJS.ProcessEnv): string | undefined {
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const file = join(dir, name);
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch {
      // not here
    }
  }
  return undefined;
}

/**
 * CLIs get an allowlist, not our whole environment: marketplace secrets are none of their business, and an
 * ANTHROPIC_API_KEY or OPENAI_API_KEY would silently replace the operator's subscription login.
 */
const CLI_ENV = [
  'PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'CODEX_HOME',
];

export function cliEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(CLI_ENV.filter((k) => env[k] !== undefined).map((k) => [k, env[k]]));
}

const MAX_OUTPUT = 8 * 1024 * 1024;

export interface RunOptions {
  command: string;
  args: string[];
  input: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal: AbortSignal;
}

/** Runs a program without a shell, in its own process group so that a timeout also ends its children. */
export function run(opts: RunOptions): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (opts.signal.aborted) return reject(new AppError('cancelled', 'Cancelled', 499));
    const child = spawn(opts.command, opts.args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      detached: true,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let size = 0;
    let failure: AppError | undefined;

    const kill = (reason: AppError) => {
      failure ??= reason;
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(
      () => kill(new AppError('provider_timeout', `${opts.command} did not answer within ${opts.timeoutMs / 1000} s`, 504)),
      opts.timeoutMs,
    );
    const onAbort = () => kill(new AppError('cancelled', 'Cancelled', 499));
    opts.signal.addEventListener('abort', onAbort, { once: true });
    const finish = () => {
      clearTimeout(timer);
      opts.signal.removeEventListener('abort', onAbort);
    };

    const collect = (into: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_OUTPUT) kill(new AppError('provider_failed', `${opts.command} produced too much output`, 502));
      else into.push(chunk);
    };
    child.stdout.on('data', collect(stdout));
    child.stderr.on('data', collect(stderr));
    child.stdin.on('error', () => {}); // the child may exit before reading everything
    child.on('error', (err: NodeJS.ErrnoException) => {
      finish();
      reject(
        err.code === 'ENOENT'
          ? new AppError('provider_unavailable', `${opts.command} is not installed on this server`, 503)
          : new AppError('provider_failed', `${opts.command} could not be started: ${err.message}`, 502),
      );
    });
    child.on('close', (code) => {
      finish();
      if (failure) reject(failure);
      else resolve({ code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
    });
    child.stdin.end(opts.input);
  });
}

/** Empty throwaway directory with only schema.json in it, used as the working directory of a CLI. */
export async function withWorkDir<T>(schema: JsonSchema, fn: (dir: string, schemaPath: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'gc-ai-'));
  try {
    const schemaPath = join(dir, 'schema.json');
    await writeFile(schemaPath, JSON.stringify(schema));
    return await fn(dir, schemaPath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Failure text of a provider mapped to an error the user can act on. */
export function providerFailure(name: string, text: string): AppError {
  const short = text.replace(/\s+/g, ' ').trim().slice(0, 300) || 'no details';
  if (/\b(usage|rate|session|weekly|hourly)[ -_]?limit|hit your .*limit|too many requests|overloaded/i.test(text)) {
    return new AppError('provider_rate_limited', `${name}: ${short}`, 429);
  }
  if (/not logged in|please run \/login|unauthori[sz]ed|invalid api key|authentication/i.test(text)) {
    return new AppError('provider_auth', `${name}: ${short}`, 502);
  }
  return new AppError('provider_failed', `${name}: ${short}`, 502);
}

/** Parses a model answer; tolerates a Markdown fence, which small local models like to add. */
export function parseJsonText(text: unknown): unknown {
  if (typeof text !== 'string' || !text.trim()) {
    throw new AppError('provider_invalid_output', 'The model returned an empty answer', 502);
  }
  const body = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try {
    return JSON.parse(body);
  } catch {
    throw new AppError('provider_invalid_output', 'The model did not return valid JSON', 502);
  }
}

export async function postJson(opts: {
  name: string;
  url: string;
  headers?: Record<string, string>;
  body: unknown;
  timeoutMs: number;
  signal: AbortSignal;
  fetch: typeof fetch;
}): Promise<unknown> {
  const timeout = AbortSignal.timeout(opts.timeoutMs);
  try {
    const res = await opts.fetch(opts.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...opts.headers },
      body: JSON.stringify(opts.body),
      signal: AbortSignal.any([timeout, opts.signal]),
      redirect: 'error', // never forward a key to another host
    });
    const text = await res.text();
    if (res.status === 429) throw new AppError('provider_rate_limited', `${opts.name}: rate limit reached`, 429);
    if (!res.ok) throw providerFailure(opts.name, `HTTP ${res.status} ${text}`);
    return parseJsonText(text);
  } catch (err) {
    if (err instanceof AppError) throw err;
    if (opts.signal.aborted) throw new AppError('cancelled', 'Cancelled', 499);
    if (timeout.aborted) {
      throw new AppError('provider_timeout', `${opts.name} did not answer within ${opts.timeoutMs / 1000} s`, 504);
    }
    const cause = err instanceof Error && err.cause instanceof Error ? `: ${err.cause.message}` : '';
    throw new AppError('provider_unavailable', `${opts.name} is not reachable (${errorMessage(err)}${cause})`, 503);
  }
}
