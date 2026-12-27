import { AppError } from '../errors.js';
import type { JsonRequest, Provider } from './types.js';
import { parseJsonText, postJson, providerFailure } from './util.js';

type Prepared = Pick<JsonRequest, 'system' | 'prompt' | 'schema' | 'task' | 'images'>;

// --- Anthropic Messages API -------------------------------------------------------------------------------

export const ANTHROPIC_DEFAULT_MODEL = 'claude-opus-5-6';
export const ANTHROPIC_VERSION = '2026-10-21';

/** Content blocks: with several images, each one follows its number so that the answer can refer to it. */
export function anthropicImages(images: Buffer[] = []) {
  return images.flatMap((image, i) => [
    ...(images.length > 1 ? [{ type: 'text', text: `Photo ${i + 1}:` }] : []),
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: image.toString('base64') } },
  ]);
}

export function anthropicBody(req: Prepared, model: string) {
  return {
    model,
    // Thinking counts towards this limit, so it is far above the size of the answer.
    max_tokens: 16_000,
    system: req.system,
    messages: [
      {
        role: 'user',
        content: [
          ...anthropicImages(req.images),
          { type: 'text', text: req.prompt },
        ],
      },
    ],
    output_config: { format: { type: 'json_schema', schema: req.schema } },
  };
}

export function parseAnthropic(raw: unknown): unknown {
  const res = raw as { stop_reason?: string; content?: { type: string; text?: string }[] };
  if (res.stop_reason === 'refusal') throw new AppError('provider_refused', 'The model declined to answer', 502);
  if (res.stop_reason === 'max_tokens') {
    throw new AppError('provider_invalid_output', 'The answer was cut off at the token limit', 502);
  }
  return parseJsonText(res.content?.filter((b) => b.type === 'text').map((b) => b.text ?? '').join(''));
}

export function anthropicApi(env: NodeJS.ProcessEnv, fetchImpl: typeof fetch): Provider {
  return {
    id: 'anthropic-api',
    supportsVision: true,
    defaultModel: ANTHROPIC_DEFAULT_MODEL,
    async availability() {
      return env.ANTHROPIC_API_KEY ? { available: true } : { available: false, detail: 'ANTHROPIC_API_KEY is not set' };
    },
    async runJson(req) {
      if (!env.ANTHROPIC_API_KEY) throw new AppError('provider_unavailable', 'ANTHROPIC_API_KEY is not set', 503);
      return parseAnthropic(
        await postJson({
          name: 'Anthropic API',
          url: 'https://api.anthropic.com/v1/messages',
          headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': ANTHROPIC_VERSION },
          body: anthropicBody(req, req.model || ANTHROPIC_DEFAULT_MODEL),
          timeoutMs: req.timeoutMs,
          signal: req.signal,
          fetch: fetchImpl,
        }),
      );
    },
  };
}

// --- OpenAI-compatible chat completions ---------------------------------------------------------------------

export function openaiBody(req: Prepared, model: string) {
  const images = req.images ?? [];
  return {
    model,
    messages: [
      { role: 'system', content: req.system },
      {
        role: 'user',
        content: [
          { type: 'text', text: req.prompt },
          ...images.flatMap((image, i) => [
            ...(images.length > 1 ? [{ type: 'text', text: `Photo ${i + 1}:` }] : []),
            { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${image.toString('base64')}` } },
          ]),
        ],
      },
    ],
    response_format: { type: 'json_schema', json_schema: { name: req.task, strict: true, schema: req.schema } },
  };
}

export function parseOpenai(raw: unknown): unknown {
  const choice = (raw as { choices?: { message?: { content?: string; refusal?: string } }[] }).choices?.[0];
  if (choice?.message?.refusal) throw new AppError('provider_refused', 'The model declined to answer', 502);
  return parseJsonText(choice?.message?.content);
}

/**
 * The base URL can be changed in the UI, the key cannot. So the key is only sent to the origin the operator set
 * in the environment (OPENAI_BASE_URL, default api.openai.com); otherwise anyone who can open the settings page
 * could have it sent to a server of their choice.
 */
export function openaiKeyFor(baseUrl: string, env: NodeJS.ProcessEnv): string | undefined {
  const trusted = new URL(env.OPENAI_BASE_URL || 'https://api.openai.com/v1').origin;
  return new URL(baseUrl).origin === trusted ? env.OPENAI_API_KEY || undefined : undefined;
}

export function openaiCompatible(env: NodeJS.ProcessEnv, fetchImpl: typeof fetch): Provider {
  const defaultModel = env.OPENAI_MODEL || undefined;
  return {
    id: 'openai-compatible',
    supportsVision: true,
    defaultModel,
    async availability(settings) {
      const base = settings.ai.openaiBaseUrl;
      const isOpenai = new URL(base).hostname === 'api.openai.com';
      if (isOpenai && !env.OPENAI_API_KEY) return { available: false, detail: 'OPENAI_API_KEY is not set' };
      if (!openaiKeyFor(base, env)) {
        return {
          available: true,
          detail: 'Requests are sent without an API key; set OPENAI_API_KEY and OPENAI_BASE_URL to this address if it needs one',
        };
      }
      return { available: true, ...(!defaultModel && { detail: 'Set a model name, there is no default' }) };
    },
    async runJson(req) {
      const model = req.model || defaultModel;
      if (!model) {
        throw new AppError('provider_unavailable', 'No model set for the OpenAI-compatible provider (settings or OPENAI_MODEL)', 503);
      }
      const base = req.settings.ai.openaiBaseUrl;
      const key = openaiKeyFor(base, env);
      return parseOpenai(
        await postJson({
          name: 'OpenAI-compatible API',
          url: `${base.replace(/\/+$/, '')}/chat/completions`,
          headers: key ? { authorization: `Bearer ${key}` } : {},
          body: openaiBody(req, model),
          timeoutMs: req.timeoutMs,
          signal: req.signal,
          fetch: fetchImpl,
        }),
      );
    },
  };
}

// --- Ollama ---------------------------------------------------------------------------------------------------

export const OLLAMA_DEFAULT_MODEL = 'qwen2.5vl:7b';

export function ollamaBody(req: Prepared, model: string) {
  return {
    model,
    stream: false,
    format: req.schema,
    options: { temperature: 0 },
    messages: [
      { role: 'system', content: req.system },
      { role: 'user', content: req.prompt, ...(req.images?.length && { images: req.images.map((i) => i.toString('base64')) }) },
    ],
  };
}

export function parseOllama(raw: unknown): unknown {
  const res = raw as { error?: string; message?: { content?: string } };
  if (res.error) throw providerFailure('Ollama', res.error);
  return parseJsonText(res.message?.content);
}

export function ollama(fetchImpl: typeof fetch): Provider {
  return {
    id: 'ollama',
    supportsVision: true,
    defaultModel: OLLAMA_DEFAULT_MODEL,
    async availability(settings) {
      const url = `${settings.ai.ollamaUrl.replace(/\/+$/, '')}/api/tags`;
      try {
        const res = await fetchImpl(url, { signal: AbortSignal.timeout(1500) });
        if (!res.ok) return { available: false, detail: `Ollama answered with HTTP ${res.status}` };
        const { models = [] } = (await res.json()) as { models?: { name: string }[] };
        const names = models.map((m) => m.name).slice(0, 10).join(', ');
        return { available: true, detail: names ? `Installed models: ${names}` : 'No models installed yet' };
      } catch {
        return { available: false, detail: 'Ollama is not reachable at the configured address' };
      }
    },
    async runJson(req) {
      return parseOllama(
        await postJson({
          name: 'Ollama',
          url: `${req.settings.ai.ollamaUrl.replace(/\/+$/, '')}/api/chat`,
          body: ollamaBody(req, req.model || OLLAMA_DEFAULT_MODEL),
          timeoutMs: req.timeoutMs,
          signal: req.signal,
          fetch: fetchImpl,
        }),
      );
    },
  };
}
