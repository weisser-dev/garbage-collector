import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CATEGORIES, DEFAULT_SETTINGS, type Settings } from '@gc/shared';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { claudeArgs, claudeInput, parseClaudeOutput } from '../src/providers/claude-cli.js';
import { codexArgs, codexThreadId, parseCodexOutput } from '../src/providers/codex-cli.js';
import {
  anthropicBody, ollamaBody, openaiBody, openaiKeyFor, parseAnthropic, parseOllama, parseOpenai,
} from '../src/providers/http.js';
import { parseRelevance, Providers } from '../src/providers/index.js';
import type { Provider } from '../src/providers/types.js';
import { cliEnv, parseJsonText, run } from '../src/providers/util.js';
import { loadSkills } from '../src/skill.js';
import { comparable, tempDir } from './helpers.js';

const skills = loadSkills(loadConfig({}).skillsDir);
const skill = skills.appraise;
const image = Buffer.from('ABC'); // QUJD
const valid = {
  name: ' Bosch  PSB 500 ', brand: 'Bosch', model: null, category: 'Elektrowerkzeug', categoryId: 'tools-garden', condition: 'used',
  conditionNotes: { de: 'a', en: 'b' }, summary: { de: 'c', en: 'd' }, searchQueries: ['bosch psb 500', 'bosch psb 500', 'x', 'y', 'z'],
  confidence: 0.9, checks: [], kind: 'single', pieces: 1, pieceSearchQueries: [],
};
const req = { task: 'identify' as const, system: 'SYS', prompt: 'PROMPT', schema: { type: 'object' } };
const signal = new AbortController().signal;

describe('skill output validation', () => {
  it('drops the frontmatter from the prompt', () => {
    expect(skill.prompt.startsWith('# Appraise')).toBe(true);
  });
  it('normalises a valid answer', () => {
    expect(skill.parse(valid)).toEqual({
      name: 'Bosch PSB 500', brand: 'Bosch', category: 'Elektrowerkzeug', categoryId: 'tools-garden', condition: 'used',
      conditionNotes: { de: 'a', en: 'b' }, summary: { de: 'c', en: 'd' }, searchQueries: ['bosch psb 500', 'x', 'y'], confidence: 0.9, checks: [],
      kind: 'single', pieces: 1,
    });
  });
  it('has the same categories in both schemas as the contract, and does not fail on an invented one', () => {
    const ids = CATEGORIES.map((c) => c.id);
    const properties = (schema: object) => (schema as { properties: Record<string, { enum?: string[]; items?: { properties: Record<string, { enum: string[] }> } }> }).properties;
    expect(properties(skill.schema).categoryId!.enum).toEqual(ids);
    expect(properties(skills.categories.schema).items!.items!.properties.categoryId!.enum).toEqual(ids);
    expect(skill.parse({ ...valid, categoryId: 'Dekoration' }).categoryId).toBe('other');
    expect(skill.parse({ ...valid, categoryId: undefined }).categoryId).toBe('other');
    expect(() => skills.categories.parse({ items: [{ id: 0, categoryId: 'x' }] })).toThrow(/schema/);
  });
  it('keeps the parts of a set consistent', () => {
    const kind = (extra: object) => {
      const { kind: k, pieces, pieceSearchQueries } = skill.parse({ ...valid, ...extra });
      return [k, pieces, pieceSearchQueries];
    };
    expect(kind({ kind: 'set', pieces: 6, pieceSearchQueries: [' a ', 'a', 'b', 'c'] })).toEqual(['set', 6, ['a', 'b']]);
    expect(kind({ kind: 'set', pieces: 21 })).toEqual(['set', 21, []]);
    expect(kind({ kind: 'set', pieces: 1, pieceSearchQueries: ['a'] })).toEqual(['single', 1, undefined]);
    expect(kind({ kind: 'single', pieces: 6, pieceSearchQueries: ['a'] })).toEqual(['single', 1, undefined]);
  });
  it('repairs confidence and missing queries', () => {
    expect(skill.parse({ ...valid, confidence: 85, searchQueries: [' '] })).toMatchObject({ confidence: 0.85, searchQueries: ['Bosch PSB 500'] });
    expect(skill.parse({ ...valid, confidence: -1 }).confidence).toBe(0);
  });
  it.each([
    ['wrong enum', { ...valid, condition: 'mint' }],
    ['a check without a question', { ...valid, checks: [{ id: 'a', ifNo: 'defective', discountPct: null, seenInPhotos: null }] }],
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
    const line = claudeInput('PROMPT', [image]);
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
    const args = codexArgs({ cwd: '/w', schemaPath: '/w/schema.json', imagePaths: ['/1.jpg', '/2.jpg'], model: 'm' });
    const joined = args.join(' ');
    expect(joined).toContain('--sandbox read-only');
    expect(joined).toContain('--disable shell_tool --disable unified_exec');
    expect(joined).toContain('web_search="disabled"');
    expect(joined).toContain('--disable image_generation');
    expect(args.slice(-5)).toEqual(['--image', '/1.jpg', '--image', '/2.jpg', '-']);
    expect(codexArgs({ cwd: '/w', imageTool: true }).join(' ')).not.toContain('image_generation');
  });
  it('only accepts a well-formed thread id as a folder name', () => {
    const line = (id: string) => JSON.stringify({ type: 'thread.started', thread_id: id });
    expect(codexThreadId(line('01a2b6fa-6115-7203-9033-4b5d5383eafc'))).toBe('01a2b6fa-6115-7203-9033-4b5d5383eafc');
    expect(codexThreadId(line('../../x'))).toBeUndefined();
  });
  it('takes the last agent message', () => {
    const msg = (text: string) => JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } });
    expect(parseCodexOutput(`${msg('thinking')}\n${msg('{"a":1}')}`, '', 0)).toEqual({ a: 1 });
    expect(() => parseCodexOutput('{"type":"turn.failed","error":{"message":"boom"}}', '', 1)).toThrow('boom');
  });
});

describe('checks from the model', () => {
  it('normalises ids, percentages and duplicates, and keeps at most four', () => {
    const raw = (id: string, extra: object = {}) => ({
      id, question: { de: 'Geht es an?', en: 'Does it power on?' }, ifNo: 'defective', discountPct: null, seenInPhotos: null, ...extra,
    });
    const checks = skill.parse({
      ...valid,
      checks: [
        raw('Powers On!', { discountPct: 50 }), raw('powers-on'), raw('??'),
        raw('cable', { ifNo: 'discount', discountPct: 200, seenInPhotos: 'yes' }), raw('lid', { ifNo: 'discount' }), raw('x'), raw('y'),
      ],
    }).checks;
    expect(checks.map((c) => [c.id, c.ifNo, c.discountPct, c.seenInPhotos])).toEqual([
      ['powers-on', 'defective', undefined, undefined], ['cable', 'discount', 90, 'yes'],
      ['lid', 'discount', 20, undefined], ['x', 'defective', undefined, undefined],
    ]);
  });
});

describe('several photos', () => {
  it('numbers them so that the answer can refer to them', () => {
    const content = JSON.parse(claudeInput('P', [image, image])).message.content;
    expect(content.map((c: { type: string; text?: string }) => c.text ?? c.type)).toEqual(['Photo 1:', 'image', 'Photo 2:', 'image', 'P']);
  });
});

describe('escalation', () => {
  type Reply = object | Error;
  function setup(replies: Record<string, Reply>, belowConfidence = 0.8) {
    const asked: string[] = [];
    const fake: Provider = {
      id: 'mock', supportsVision: true, defaultModel: 'small',
      availability: async () => ({ available: true }),
      runJson: async ({ model = 'small', images }) => {
        asked.push(`${model}:${images?.length}`);
        const reply = replies[model]!;
        if (reply instanceof Error) throw reply;
        return { ...valid, ...reply };
      },
    };
    const providers = new Providers({ env: {}, skills, timeoutMs: 1000, fetch, override: [fake] });
    const settings: Settings = structuredClone(DEFAULT_SETTINGS);
    settings.ai.identify = { provider: 'mock' };
    settings.ai.escalation = { enabled: true, belowConfidence, to: { provider: 'mock', model: 'large' } };
    return { asked, settings, run: () => providers.identify([image, image], 2, settings, signal) };
  }

  it('is not used at or above the limit', async () => {
    const { run, asked } = setup({ small: { confidence: 0.8 } });
    expect((await run()).identifiedBy).toEqual({ provider: 'mock', model: 'small' });
    expect(asked).toEqual(['small:2']);
  });
  it('sends all photos to the second model below the limit and uses its answer', async () => {
    const { run, asked } = setup({ small: { confidence: 0.79 }, large: { confidence: 0.6, name: 'Better' } });
    expect(await run()).toMatchObject({
      identification: { name: 'Better', confidence: 0.6 },
      identifiedBy: { model: 'large', escalatedFrom: { provider: 'mock', model: 'small', confidence: 0.79 } },
    });
    expect(asked).toEqual(['small:2', 'large:2']);
  });
  it('keeps the first answer when the second call fails', async () => {
    const { run } = setup({ small: { confidence: 0.3 }, large: new Error('limit') });
    const result = await run();
    expect(result.identification.confidence).toBe(0.3);
    expect(result.identifiedBy).toEqual({ provider: 'mock', model: 'small' });
  });
  it('does not ask the same model twice, nor when disabled', async () => {
    const same = setup({ small: { confidence: 0.3 } });
    same.settings.ai.escalation.to = { provider: 'mock', model: 'small' };
    await same.run();
    const off = setup({ small: { confidence: 0.3 } });
    off.settings.ai.escalation.enabled = false;
    await off.run();
    expect([same.asked, off.asked]).toEqual([['small:2'], ['small:2']]);
  });
});

describe('http providers', () => {
  it('builds the Anthropic request and parses the answer', () => {
    expect(anthropicBody({ ...req, images: [image] }, 'm')).toMatchObject({
      model: 'm', system: 'SYS', output_config: { format: { type: 'json_schema', schema: req.schema } },
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', data: 'QUJD' } }, { type: 'text', text: 'PROMPT' }] }],
    });
    expect(parseAnthropic({ stop_reason: 'end_turn', content: [{ type: 'thinking' }, { type: 'text', text: '{"a":1}' }] })).toEqual({ a: 1 });
    expect(() => parseAnthropic({ stop_reason: 'refusal', content: [] })).toThrow(/declined/);
    expect(() => parseAnthropic({ stop_reason: 'max_tokens', content: [] })).toThrow(/cut off/);
  });
  it('builds the OpenAI-compatible request and parses the answer', () => {
    const body = openaiBody({ ...req, images: [image] }, 'm');
    expect(body.messages[1]!.content[1]).toEqual({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } });
    expect(body.response_format.json_schema).toMatchObject({ strict: true, schema: req.schema });
    expect(parseOpenai({ choices: [{ message: { content: '{"a":1}' } }] })).toEqual({ a: 1 });
  });
  it('builds the Ollama request and parses the answer', () => {
    expect(ollamaBody({ ...req, images: [image] }, 'm')).toMatchObject({ stream: false, format: req.schema, messages: [{ role: 'system' }, { images: ['QUJD'] }] });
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
      env: {}, skills, timeoutMs: 1000,
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init!.body)));
        return Response.json({ message: { content: '{"results":[{"index":0,"reason":"wanted"}]}' } });
      },
    });
    const settings: Settings = structuredClone(DEFAULT_SETTINGS);
    settings.ai.relevance = { provider: 'ollama' };
    expect(await providers.judgeRelevance(skill.parse(valid), list, settings, signal)).toEqual({ 'https://example.test/1': 'wanted' });
    const sent = JSON.parse(bodies[0]!.messages[1]!.content);
    expect(sent.listings).toHaveLength(2);
    expect(sent.item).not.toHaveProperty('pieces');
    expect(bodies[0]!.messages[0]!.content).not.toContain('The quantity decides here');

    // A set and one piece of it are asked about with opposite instructions.
    await providers.judgeRelevance(skill.parse(valid), list, settings, signal, { offer: 'set', pieces: 6 });
    const set = bodies.pop()!.messages;
    expect(JSON.parse(set[1]!.content).item.pieces).toBe(6);
    expect(set[0]!.content).toContain('The item is a SET');
    await providers.judgeRelevance(skill.parse(valid), list, settings, signal, { offer: 'piece', ofSetOf: 6, query: 'becher' });
    const piece = bodies.pop()!.messages;
    expect(JSON.parse(piece[1]!.content).item).toMatchObject({ ownedPieces: 6, onePiece: 'becher' });
    expect(piece[0]!.content).toContain('exactly one such piece');
    settings.ai.relevance = { provider: 'mock' };
    expect(await providers.judgeRelevance(skill.parse(valid), list, settings, signal)).toEqual({});
    expect(bodies).toHaveLength(1);
  });
});
