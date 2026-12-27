import { readFile } from 'node:fs/promises';
import { AppError } from '../errors.js';
import type { JsonRequest, Provider } from './types.js';
import { cliEnv, findBinary, providerFailure, run, withWorkDir } from './util.js';

/** CLI alias for the current Sonnet; enough for this task and lighter on subscription limits than Opus. */
const DEFAULT_MODEL = 'sonnet';

/**
 * Headless Claude Code with the operator's own login.
 *
 * The photo and the listing titles are untrusted, so the model gets no tools at all (`--tools ""`): the image
 * goes in as a base64 block on stdin instead of being read from disk. The only tool left is the CLI's own
 * StructuredOutput, which carries the answer. `--safe-mode`, `--restricted` and `--strict-mcp-config` keep the
 * operator's CLAUDE.md, hooks, plugins, settings and MCP servers out. `--bare` is not used because it ignores
 * the subscription login.
 */
export function claudeArgs(req: Pick<JsonRequest, 'system' | 'schema' | 'model'>): string[] {
  return [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose', // required by stream-json output
    '--model', req.model || DEFAULT_MODEL,
    '--effort', 'low',
    '--tools', '',
    '--safe-mode',
    '--restricted',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--permission-mode', 'dontAsk',
    '--permission-prompts', 'none',
    '--system-prompt', req.system,
    '--json-schema', JSON.stringify(req.schema),
  ];
}

export function claudeInput(prompt: string, imageBase64?: string): string {
  const content = [
    ...(imageBase64
      ? [{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: imageBase64 } }]
      : []),
    { type: 'text', text: prompt },
  ];
  return `${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`;
}

interface ResultEvent {
  type: 'result';
  subtype?: string;
  is_error?: boolean;
  result?: string;
  errors?: string[];
  structured_output?: unknown;
}

export function parseClaudeOutput(stdout: string, stderr: string, code: number | null): unknown {
  let result: ResultEvent | undefined;
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      const event = JSON.parse(line) as { type?: string };
      if (event.type === 'result') result = event as ResultEvent;
    } catch {
      // not an event line
    }
  }
  if (!result || result.is_error || result.subtype !== 'success') {
    const detail = result?.result || result?.errors?.join('; ') || stderr || result?.subtype || `exit code ${code}`;
    throw providerFailure('Claude CLI', detail);
  }
  if (result.structured_output === undefined || result.structured_output === null) {
    throw new AppError('provider_invalid_output', 'Claude CLI returned no structured output', 502);
  }
  return result.structured_output;
}

export function claudeCli(env: NodeJS.ProcessEnv): Provider {
  return {
    id: 'claude-cli',
    supportsVision: true,
    defaultModel: DEFAULT_MODEL,
    async availability() {
      return findBinary('claude', env)
        ? { available: true, detail: 'Uses the login of the claude CLI on the server (login state is not checked)' }
        : { available: false, detail: 'The claude CLI is not on the PATH of the server' };
    },
    async runJson(req) {
      const image = req.imagePath ? (await readFile(req.imagePath)).toString('base64') : undefined;
      return withWorkDir(req.schema, async (cwd) => {
        const out = await run({
          command: 'claude',
          args: claudeArgs(req),
          input: claudeInput(req.prompt, image),
          cwd,
          env: cliEnv(env),
          timeoutMs: req.timeoutMs,
          signal: req.signal,
        });
        return parseClaudeOutput(out.stdout, out.stderr, out.code);
      });
    },
  };
}
