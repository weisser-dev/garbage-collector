import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { AppError } from '../errors.js';
import type { Provider } from './types.js';
import { cliEnv, findBinary, parseJsonText, providerFailure, run, withWorkDir } from './util.js';

/** Everything that would let text in a photo cause an action. Checked with Codex 0.179.0. */
const DISABLED_FEATURES = [
  'shell_tool', 'unified_exec', 'view_image', 'apps', 'plugins', 'hooks', 'browser_use', 'computer_use', 'goals',
];

interface CodexOptions {
  cwd: string;
  schemaPath?: string;
  imagePaths?: string[];
  model?: string;
  /** Leaves the built-in image tool on. It returns a picture and cannot touch anything else. */
  imageTool?: boolean;
}

/**
 * `codex exec` with the operator's own login. Same rules as for Claude: no shell, no file reading, no web, no
 * user configuration, and the read-only sandbox as a second barrier. Images are attached with `--image`.
 */
export function codexArgs(opts: CodexOptions): string[] {
  const disabled = opts.imageTool ? DISABLED_FEATURES : [...DISABLED_FEATURES, 'image_generation'];
  return [
    'exec',
    '--json',
    '--ephemeral',
    '--skip-git-repo-check',
    '--ignore-user-config',
    '--ignore-rules',
    '--no-subagents',
    '--sandbox', 'read-only',
    '--cd', opts.cwd,
    ...disabled.flatMap((f) => ['--disable', f]),
    '-c', 'web_search="disabled"',
    '-c', 'approval_policy="never"',
    '-c', 'project_doc_max_bytes=0',
    '-c', 'model_reasoning_effort="low"',
    ...(opts.schemaPath ? ['--output-schema', opts.schemaPath] : []),
    ...(opts.model ? ['--model', opts.model] : []),
    ...(opts.imagePaths ?? []).flatMap((p) => ['--image', p]),
    '-', // prompt from stdin; also ends the variadic --image list
  ];
}

interface CodexEvent {
  type?: string;
  thread_id?: string;
  message?: string;
  error?: { message?: string };
  item?: { type?: string; text?: string };
}

const events = (stdout: string): CodexEvent[] =>
  stdout.split('\n').flatMap((line) => {
    if (!line.startsWith('{')) return [];
    try {
      return [JSON.parse(line) as CodexEvent];
    } catch {
      return [];
    }
  });

function assertSuccess(stdout: string, stderr: string, code: number | null): void {
  if (code === 0) return;
  const failure = events(stdout).findLast((e) => e.type === 'turn.failed' || e.type === 'error');
  throw providerFailure('Codex CLI', failure?.error?.message || failure?.message || stderr || `exit code ${code}`);
}

export function parseCodexOutput(stdout: string, stderr: string, code: number | null): unknown {
  assertSuccess(stdout, stderr, code);
  const answer = events(stdout).findLast((e) => e.type === 'item.completed' && e.item?.type === 'agent_message');
  if (!answer) throw new AppError('provider_invalid_output', 'Codex CLI returned no answer', 502);
  return parseJsonText(answer.item?.text);
}

/** Codex stores pictures under generated_images/<thread id>; the id becomes part of a path, so it is checked. */
export function codexThreadId(stdout: string): string | undefined {
  const id = events(stdout).find((e) => e.type === 'thread.started')?.thread_id;
  return id && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) ? id : undefined;
}

export function codexCli(env: NodeJS.ProcessEnv): Provider {
  const generatedDir = join(env.CODEX_HOME || join(env.HOME || homedir(), '.codex'), 'generated_images');
  return {
    id: 'codex-cli',
    supportsVision: true,
    async availability() {
      return findBinary('codex', env)
        ? { available: true, detail: 'Uses the login of the codex CLI on the server (login state is not checked)' }
        : { available: false, detail: 'The codex CLI is not on the PATH of the server' };
    },
    async runJson(req) {
      return withWorkDir(req.schema, async (cwd, schemaPath) => {
        const out = await run({
          command: 'codex',
          args: codexArgs({ cwd, schemaPath, imagePaths: await writeImages(cwd, req.images ?? []), model: req.model }),
          input: `${req.system}\n\n# Task\n\n${req.prompt}\n`,
          cwd,
          env: cliEnv(env),
          timeoutMs: req.timeoutMs,
          signal: req.signal,
        });
        return parseCodexOutput(out.stdout, out.stderr, out.code);
      });
    },
    async editImage(req) {
      return withWorkDir({}, async (cwd) => {
        const out = await run({
          command: 'codex',
          args: codexArgs({ cwd, imagePaths: await writeImages(cwd, [req.image]), imageTool: true }),
          input: req.prompt,
          cwd,
          env: cliEnv(env),
          timeoutMs: req.timeoutMs,
          signal: req.signal,
        });
        const thread = codexThreadId(out.stdout);
        const dir = thread && join(generatedDir, thread);
        try {
          assertSuccess(out.stdout, out.stderr, out.code);
          const image = dir && (await newestImage(dir));
          if (!image) throw new AppError('provider_invalid_output', 'Codex CLI did not produce a picture', 502);
          return image;
        } finally {
          if (dir) await rm(dir, { recursive: true, force: true });
        }
      });
    },
  };
}

async function writeImages(dir: string, images: Buffer[]): Promise<string[]> {
  return Promise.all(
    images.map(async (image, i) => {
      const path = join(dir, `photo-${i + 1}.jpg`);
      await writeFile(path, image);
      return path;
    }),
  );
}

async function newestImage(dir: string): Promise<Buffer | undefined> {
  const names = await readdir(dir).catch(() => []);
  const files = await Promise.all(
    names
      .filter((n) => /\.(png|jpe?g|webp)$/i.test(n))
      .map(async (n) => ({ path: join(dir, n), time: (await stat(join(dir, n))).mtimeMs })),
  );
  const newest = files.sort((a, b) => b.time - a.time)[0];
  return newest && readFile(newest.path);
}
