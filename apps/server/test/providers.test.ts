import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_SETTINGS, type Settings } from '@gc/shared';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { claudeArgs, claudeInput, parseClaudeOutput } from '../src/providers/claude-cli.js';
import { codexArgs, parseCodexOutput } from '../src/providers/codex-cli.js';
import {
  anthropicBody, ollamaBody, openaiBody, openaiKeyFor, parseAnthropic, parseOllama, parseOpenai,
} from '../src/providers/http.js';
import { parseRelevance, Providers } from '../src/providers/index.js';
import { cliEnv, parseJsonText, run } from '../src/providers/util.js';
import { loadSkill } from '../src/skill.js';
import { comparable, tempDir } from './helpers.js';

const skill = loadSkill(loadConfig({}).skillDir);
const valid = {
  name: ' Bosch  PSB 500 ', brand: 'Bosch', model: null, category: 'Elektrowerkzeug', condition: 'used',
  conditionNotes: { de: 'a', en: 'b' }, summary: { de: 'c', en: 'd' }, searchQueries: ['bosch psb 500', 'bosch psb 500', 'x', 'y', 'z'],
  confidence: 0.9,
};
const req = { task: 'identify' as const, system: 'SYS', prompt: 'PROMPT', schema: { type: 'object' } };
const signal = new AbortController().signal;

describe('skill output validation', () => {
  it('drops the frontmatter from the prompt', () => {
    expect(skill.prompt.startsWith('# Appraise')).toBe(true);
  });
  it('normalises a valid answer', () => {
    expect(skill.parse(valid)).toEqual({
      name: 'Bosch PSB 500', brand: 'Bosch', category: 'Elektrowerkzeug', condition: 'used',
      conditionNotes: { de: 'a', en: 'b' }, summary: { de: 'c', en: 'd' }, searchQueries: ['bosch psb 500', 'x', 'y'], confidence: 0.9,
    });
  });
  it('repairs confidence and missing queries', () => {
    expect(skill.parse({ ...valid, confidence: 85, searchQueries: [' '] })).toMatchObject({ confidence: 0.85, searchQueries: ['Bosch PSB 500'] });
    expect(skill.parse({ ...valid, confidence: -1 }).confidence).toBe(0);
  });
  it.each([
    ['wrong enum', { ...valid, condition: 'mint' }],
    ['missing field', { ...valid, summary: undefined }],
    ['extra field', { ...valid, price: 5 }],
    ['empty name', { ...valid, name: ' ' }],
    ['not an object', 'hello'],
  ])('rejects %s', (_name, raw) => {
    expect(() => skill.parse(raw)).toThrow(expect.objectContaining({ code: 'provider_invalid_output' }));
  });
});

describe('claude-cli', () => {
  it('offers no tools and keeps user configuration out', () => {
    const args = claudeArgs(req);
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    expect(args).toEqual(expect.arrayContaining(['--safe-mode', '--restricted', '--strict-mcp-config', '--no-session-persistence']));
    expect(args.join(' ')).not.toMatch(/dangerously|bypass|add-dir/);
  });
  it('sends the image inline', () => {
    const line = claudeInput('PROMPT', 'QUJD');
    expect(line.trimEnd()).not.toContain('\n');
    expect(JSON.parse(line).message.content[0].source).toEqual({ type: 'base64', media_type: 'image/jpeg', data: 'QUJD' });
  });
  it('reads structured output and maps failures', () => {
    const line = (o: object) => `{"type":"system"}\nnoise\n${JSON.stringify({ type: 'result', ...o })}\n`;
    expect(parseClaudeOutput(line({ subtype: 'success', structured_output: { a: 1 } }), '', 0)).toEqual({ a: 1 });
    const code = (fn: () => unknown) => {
      try { fn(); } catch (e) { return (e as { code: string }).code; }
    };
    expect(code(() => parseClaudeOutput(line({ subtype: 'success', is_error: true, result: "You've hit your session limit" }), '', 1))).toBe('provider_rate_limited');
    expect(code(() => parseClaudeOutput('', 'Not logged in', 1))).toBe('provider_auth');
    expect(code(() => parseClaudeOutput(line({ subtype: 'success', result: 'hi' }), '', 0))).toBe('provider_invalid_output');
  });
});

describe('codex-cli', () => {
  it('runs read-only without shell or web, and ends the image list', () => {
    const args = codexArgs({ cwd: '/w', schemaPath: '/w/schema.json', imagePath: '/i.jpg', model: 'm' });
    const joined = args.join(' ');
    expect(joined).toContain('--sandbox read-only');
    expect(joined).toContain('--disable shell_tool --disable unified_exec');
    expect(joined).toContain('web_search="disabled"');
    expect(args.slice(-3)).toEqual(['--image', '/i.jpg', '-']);
  });
  it('takes the last agent message', () => {
    const msg = (text: string) => JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } });
    expect(parseCodexOutput(`${msg('thinking')}\n${msg('{"a":1}')}`, '', 0)).toEqual({ a: 1 });
    expect(() => parseCodexOutput('{"type":"turn.failed","error":{"message":"boom"}}', '', 1)).toThrow('boom');
  });
});

describe('http providers', () => {
  it('builds the Anthropic request and parses the answer', () => {
    expect(anthropicBody(req, 'm', 'QUJD')).toMatchObject({
      model: 'm', system: 'SYS', output_config: { format: { type: 'json_schema', schema: req.schema } },
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', data: 'QUJD' } }, { type: 'text', text: 'PROMPT' }] }],
    });
    expect(parseAnthropic({ stop_reason: 'end_turn', content: [{ type: 'thinking' }, { type: 'text', text: '{"a":1}' }] })).toEqual({ a: 1 });
    expect(() => parseAnthropic({ stop_reason: 'refusal', content: [] })).toThrow(/declined/);
    expect(() => parseAnthropic({ stop_reason: 'max_tokens', content: [] })).toThrow(/cut off/);
  });
  it('builds the OpenAI-compatible request and parses the answer', () => {
    const body = openaiBody(req, 'm', 'QUJD');
    expect(body.messages[1]!.content[1]).toEqual({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } });
    expect(body.response_format.json_schema).toMatchObject({ strict: true, schema: req.schema });
    expect(parseOpenai({ choices: [{ message: { content: '{"a":1}' } }] })).toEqual({ a: 1 });
  });
  it('builds the Ollama request and parses the answer', () => {
    expect(ollamaBody(req, 'm', 'QUJD')).toMatchObject({ stream: false, format: req.schema, messages: [{ role: 'system' }, { images: ['QUJD'] }] });
    expect(parseOllama({ message: { content: '```json\n{"a":1}\n```' } })).toEqual({ a: 1 });
    expect(() => parseOllama({ error: 'model not found' })).toThrow('model not found');
  });
  it('sends the OpenAI key only to the host set in the environment', () => {
    const env = { OPENAI_API_KEY: 'k' };
    expect(openaiKeyFor('https://api.openai.com/v1', env)).toBe('k');
    expect(openaiKeyFor('https://evil.test/v1', env)).toBeUndefined();
    expect(openaiKeyFor('http://llm.lan/v1', { ...env, OPENAI_BASE_URL: 'http://llm.lan/v1' })).toBe('k');
  });
});

describe('process runner', () => {
  const base = { args: [], input: '', cwd: '/', env: process.env, timeoutMs: 5000, signal };
  it('hides secrets from CLIs', () => {
    expect(cliEnv({ PATH: '/bin', EBAY_CLIENT_SECRET: 's', ANTHROPIC_API_KEY: 'k' })).toEqual({ PATH: '/bin' });
  });
  it('passes arguments without a shell', async () => {
    expect((await run({ ...base, command: 'echo', args: ['$(id); `id`'] })).stdout).toBe('$(id); `id`\n');
  });
  it('kills a hanging program and its children', async () => {
    const file = join(tempDir(), 'hang.sh');
    writeFileSync(file, '#!/bin/sh\nsleep 30 &\nwait\n');
    chmodSync(file, 0o755);
    const started = Date.now();
    await expect(run({ ...base, command: file, timeoutMs: 200 })).rejects.toMatchObject({ code: 'provider_timeout' });
    expect(Date.now() - started).toBeLessThan(3000);
  });
  it('reports a missing program', async () => {
    await expect(run({ ...base, command: 'gc-no-such-program' })).rejects.toMatchObject({ code: 'provider_unavailable' });
  });
  it('rejects text that is not JSON', () => {
    expect(() => parseJsonText('Sure! Here it is')).toThrow(/valid JSON/);
  });
});

describe('relevance check', () => {
  const list = [comparable(1), comparable(2)];
  it('maps indexes to urls and ignores unknown ones', () => {
    const raw = { results: [{ index: 1, reason: 'accessory' }, { index: 9, reason: 'other' }, { index: -1, reason: 'other' }] };
    expect(parseRelevance(raw, list)).toEqual({ 'https://example.test/2': 'accessory' });
    expect(() => parseRelevance({ results: [{ index: 0, reason: 'cheap' }] }, list)).toThrow(/schema/);
  });
  it('sends listing titles as JSON data over the configured provider, and nothing for "mock"', async () => {
    const bodies: { messages: { content: string }[] }[] = [];
    const providers = new Providers({
      env: {}, skill, timeoutMs: 1000,
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init!.body)));
        return Response.json({ message: { content: '{"results":[{"index":0,"reason":"wanted"}]}' } });
      },
    });
    const settings: Settings = structuredClone(DEFAULT_SETTINGS);
    settings.ai.relevance = { provider: 'ollama' };
    expect(await providers.judgeRelevance(skill.parse(valid), list, settings, signal)).toEqual({ 'https://example.test/1': 'wanted' });
    expect(JSON.parse(bodies[0]!.messages[1]!.content).listings).toHaveLength(2);
    settings.ai.relevance = { provider: 'mock' };
    expect(await providers.judgeRelevance(skill.parse(valid), list, settings, signal)).toEqual({});
    expect(bodies).toHaveLength(1);
  });
});
