import { AppError } from '../errors.js';
import type { Provider } from './types.js';
import { cliEnv, findBinary, parseJsonText, providerFailure, run, withWorkDir } from './util.js';

/** Everything that would let text in a photo cause an action. Checked with Codex 0.179.0. */
const DISABLED_FEATURES = [
  'shell_tool', 'unified_exec', 'view_image', 'image_generation', 'apps', 'plugins', 'hooks', 'browser_use',
  'computer_use', 'goals',
];

/**
 * `codex exec` with the operator's own login. Same rules as for Claude: no shell, no file reading, no web, no
 * user configuration, and the read-only sandbox as a second barrier. The image is attached with `-i`.
 */
export function codexArgs(opts: { cwd: string; schemaPath: string; imagePath?: string; model?: string }): string[] {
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
    ...DISABLED_FEATURES.flatMap((f) => ['--disable', f]),
    '-c', 'web_search="disabled"',
    '-c', 'approval_policy="never"',
    '-c', 'project_doc_max_bytes=0',
    '-c', 'model_reasoning_effort="low"',
    '--output-schema', opts.schemaPath,
    ...(opts.model ? ['--model', opts.model] : []),
    ...(opts.imagePath ? ['--image', opts.imagePath] : []),
    '-', // prompt from stdin; also ends the variadic --image list
  ];
}

interface CodexEvent {
  type?: string;
  message?: string;
  error?: { message?: string };
  item?: { type?: string; text?: string };
}

export function parseCodexOutput(stdout: string, stderr: string, code: number | null): unknown {
  let answer: string | undefined;
  let failure: string | undefined;
  for (const line of stdout.split('\n')) {
    if (!line.startsWith('{')) continue;
    let event: CodexEvent;
    try {
      event = JSON.parse(line) as CodexEvent;
    } catch {
      continue;
    }
    if (event.type === 'item.completed' && event.item?.type === 'agent_message') answer = event.item.text;
    if (event.type === 'turn.failed' || event.type === 'error') failure = event.error?.message ?? event.message ?? failure;
  }
  if (code !== 0) throw providerFailure('Codex CLI', failure || stderr || `exit code ${code}`);
  if (answer === undefined) throw new AppError('provider_invalid_output', 'Codex CLI returned no answer', 502);
  return parseJsonText(answer);
}

export function codexCli(env: NodeJS.ProcessEnv): Provider {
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
          args: codexArgs({ cwd, schemaPath, imagePath: req.imagePath, model: req.model }),
          input: `${req.system}\n\n# Task\n\n${req.prompt}\n`,
          cwd,
          env: cliEnv(env),
          timeoutMs: req.timeoutMs,
          signal: req.signal,
        });
        return parseCodexOutput(out.stdout, out.stderr, out.code);
      });
    },
  };
}
