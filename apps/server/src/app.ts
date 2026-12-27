import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import fastifyMultipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import type { ApiError, Item, ItemEvent } from '@gc/shared';
import Fastify, { type FastifyError, type FastifyInstance, type FastifyReply } from 'fastify';
import { z } from 'zod';
import type { Config } from './config.js';
import { toCsv } from './csv.js';
import { Store } from './db.js';
import { AppError } from './errors.js';
import { ImageStore, MEDIA_NAME } from './images.js';
import { Pipeline } from './pipeline.js';
import { Providers } from './providers/index.js';
import { SettingsStore } from './settings.js';
import { loadSkill } from './skill.js';
import { EbaySource } from './sources/ebay.js';
import { KleinanzeigenSource } from './sources/kleinanzeigen.js';
import type { PriceSource } from './sources/types.js';

export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_FILES = 50;
const PING_MS = 25_000;

const text = (max: number) => z.string().trim().max(max);
const bilingual = z.object({ de: text(1000), en: text(1000) });
const price = z.number().positive().max(10_000_000);

const patchSchema = z.object({
  identification: z
    .object({
      name: text(200).min(1),
      brand: text(100),
      model: text(100),
      category: text(100),
      condition: z.enum(['new', 'good', 'used', 'defective', 'unknown']),
      conditionNotes: bilingual,
      summary: bilingual,
      searchQueries: z.array(text(100).min(1)).min(1).max(3),
      confidence: z.number().min(0).max(1),
    })
    .partial()
    .optional(),
  manual: z
    .array(
      z.object({
        source: z.enum(['kleinanzeigen', 'ebay']),
        minPriceEur: price,
        maxPriceEur: price.optional(),
        offerCount: z.number().int().min(0).max(10_000_000),
      }),
    )
    .max(10)
    .optional(),
  comparableOverrides: z.array(z.object({ url: z.string().max(2000), relevant: z.boolean() })).max(500).optional(),
});

const batchIdSchema = z.string().regex(/^[\w-]{1,64}$/);

export interface AppDeps {
  /** Replaces the network for providers and sources in tests. */
  fetch?: typeof fetch;
  sources?: PriceSource[];
  logger?: boolean;
}

export async function buildApp(config: Config, deps: AppDeps = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: deps.logger ?? false, bodyLimit: 1024 * 1024 });
  const fetchImpl = deps.fetch ?? fetch;

  const store = new Store(config.dataDir);
  const settings = new SettingsStore(store);
  const images = new ImageStore(config.dataDir);
  const providers = new Providers({
    env: config.env,
    skill: loadSkill(config.skillDir),
    timeoutMs: config.aiTimeoutMs,
    fetch: fetchImpl,
  });
  const sources = deps.sources ?? [
    new KleinanzeigenSource({ store, fetch: fetchImpl }),
    new EbaySource({ store, env: config.env, fetch: fetchImpl }),
  ];

  const clients = new Set<FastifyReply['raw']>();
  const emit = (event: ItemEvent) => {
    const message = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of clients) client.write(message);
  };
  const ping = setInterval(() => emit({ type: 'ping' }), PING_MS);

  const pipeline = new Pipeline({
    store,
    settings,
    images,
    providers,
    sources,
    concurrency: config.concurrency,
    emit,
    log: (message, err) => app.log.error({ err }, message),
  });

  app.addHook('preClose', async () => {
    clearInterval(ping);
    pipeline.stop();
    for (const client of clients) client.end();
  });
  app.addHook('onClose', async () => store.close());

  // There is no login, so at least keep other websites from changing data through the user's browser.
  app.addHook('onRequest', async (req) => {
    if (req.method === 'GET' || req.method === 'HEAD') return;
    if (req.headers['sec-fetch-site'] === 'cross-site') {
      throw new AppError('cross_site', 'Cross-site requests are not allowed', 403);
    }
    // Browsers without Sec-Fetch-Site still send Origin on writes; it must name the host that was asked.
    const origin = req.headers.origin;
    if (origin && origin !== 'null') {
      let originHost = '';
      try {
        originHost = new URL(origin).host;
      } catch {
        // not a URL: treated as foreign
      }
      if (originHost !== req.headers.host) {
        throw new AppError('cross_site', 'Cross-site requests are not allowed', 403);
      }
    }
  });

  app.setErrorHandler((err: FastifyError | AppError, req, reply) => {
    const status = err instanceof AppError ? err.status : (err.statusCode ?? 500);
    if (status >= 500) req.log.error({ err }, 'request failed');
    const body: ApiError = {
      error:
        status >= 500 && !(err instanceof AppError)
          ? { code: 'internal', message: 'Internal server error' }
          : { code: err.code ?? 'bad_request', message: err.message },
    };
    return reply.status(status).send(body);
  });

  await app.register(fastifyMultipart, {
    limits: { fileSize: MAX_FILE_BYTES, files: MAX_FILES, fields: 5, fieldSize: 1000 },
  });

  app.get('/api/health', async () => ({ ok: true, version: config.version }));
  app.get('/api/settings', async () => settings.get());
  app.put('/api/settings', async (req) => {
    const updated = settings.update(req.body);
    pipeline.revalueAll();
    return updated;
  });
  app.get('/api/providers', async () => providers.info(settings.get()));
  app.get('/api/sources', async () => [
    ...sources.map((s) => s.info(settings.get())),
    { id: 'manual', enabled: true, configured: true, detail: 'Prices entered by hand per item' },
  ]);

  app.post('/api/items', async (req, reply) => {
    if (!req.isMultipart()) throw new AppError('invalid_upload', 'Expected multipart/form-data', 415);
    let batchId: string = randomUUID();
    const saved: { id: string; originalName: string }[] = [];
    try {
      // One file in memory at a time; nothing is queued until the whole request was read without an error.
      for await (const part of req.parts()) {
        if (part.type === 'field') {
          if (part.fieldname === 'batchId' && part.value !== '') {
            const parsed = batchIdSchema.safeParse(part.value);
            if (!parsed.success) throw new AppError('invalid_batch_id', 'batchId may contain letters, digits, _ and - only');
            batchId = parsed.data;
          }
          continue;
        }
        if (part.fieldname !== 'images') throw new AppError('invalid_upload', 'Files must be sent in the field "images"');
        const id = randomUUID();
        const originalName = (part.filename || 'photo').replace(/[\u0000-\u001f\u007f]/g, '').slice(-200) || 'photo';
        const bytes = await part.toBuffer();
        saved.push({ id, originalName });
        await images.save(id, bytes, originalName);
      }
      if (saved.length === 0) throw new AppError('invalid_upload', 'No images in the field "images"');
    } catch (err) {
      await Promise.all(saved.map((s) => images.remove(s.id)));
      throw err;
    }
    const now = new Date().toISOString();
    const items = saved.map(
      ({ id, originalName }): Item => ({
        id,
        batchId,
        createdAt: now,
        updatedAt: now,
        status: 'queued',
        originalName,
        imageUrl: `/media/${id}.jpg`,
        thumbUrl: `/media/${id}_thumb.jpg`,
        sources: [],
        manual: [],
      }),
    );
    pipeline.add(items);
    return reply.status(201).send(items);
  });

  app.get<{ Querystring: { batchId?: string } }>('/api/items', async (req) =>
    store.list(req.query.batchId || undefined).map((r) => r.item),
  );
  app.get<{ Params: { id: string } }>('/api/items/:id', async (req) => {
    const record = store.get(req.params.id);
    if (!record) throw new AppError('not_found', 'Item not found', 404);
    return record.item;
  });
  app.patch<{ Params: { id: string } }>('/api/items/:id', async (req) => {
    const parsed = patchSchema.safeParse(req.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new AppError('invalid_patch', `${issue?.path.join('.') || 'body'}: ${issue?.message ?? 'invalid'}`);
    }
    return pipeline.patch(req.params.id, parsed.data);
  });
  app.post<{ Params: { id: string } }>('/api/items/:id/retry', async (req) => pipeline.retry(req.params.id));
  app.delete<{ Params: { id: string } }>('/api/items/:id', async (req, reply) => {
    await pipeline.delete(req.params.id);
    return reply.status(204).send();
  });

  app.get('/api/events', (req, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    reply.raw.write('retry: 3000\n\n');
    clients.add(reply.raw);
    req.raw.on('close', () => clients.delete(reply.raw));
  });

  app.get<{ Querystring: { batchId?: string } }>('/api/export.csv', async (req, reply) =>
    reply
      .header('content-type', 'text/csv; charset=utf-8')
      .header('content-disposition', 'attachment; filename="garbage-collector.csv"')
      .send(toCsv(store.list(req.query.batchId || undefined).map((r) => r.item))),
  );

  // Registered once for sendFile(); the built PWA is served when it exists.
  const webDir = existsSync(join(config.webDir, 'index.html')) ? config.webDir : undefined;
  await app.register(fastifyStatic, {
    root: webDir ?? images.dir,
    serve: webDir !== undefined,
    cacheControl: false,
    setHeaders: (reply, path) => {
      const immutable = /[\\/]assets[\\/]/.test(path) || path.startsWith(images.dir);
      reply.header('cache-control', immutable ? 'public, max-age=31536000, immutable' : 'no-cache');
    },
  });

  app.get<{ Params: { file: string } }>('/media/:file', async (req, reply) => {
    if (!MEDIA_NAME.test(req.params.file)) throw new AppError('not_found', 'File not found', 404);
    return reply.sendFile(req.params.file, images.dir);
  });

  app.setNotFoundHandler((req, reply) => {
    const path = req.url.split('?')[0]!;
    if (webDir && req.method === 'GET' && !/^\/(api|media)(\/|$)/.test(path) && !/\.\w+$/.test(path)) {
      return reply.sendFile('index.html');
    }
    return reply.status(404).send({ error: { code: 'not_found', message: 'Not found' } } satisfies ApiError);
  });

  app.addHook('onReady', async () => pipeline.resume());
  return app;
}
