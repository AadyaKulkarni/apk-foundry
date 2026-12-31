import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import type { Config } from './config.ts';
import { isTerminal, Store, type Job } from './db.ts';
import { archiveUrl, downloadRepo } from './github.ts';
import { Logs } from './logs.ts';
import { prometheus } from './metrics.ts';
import { findProjectRoot, preflight } from './preflight.ts';
import { buildQueue, enqueue } from './queue.ts';
import { extractZip, UploadError } from './unzip.ts';
import { createStorage, signedKey } from './storage.ts';
import { jobDir } from './worker.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const digest = (text: string) => createHash('sha256').update(text).digest();

class HttpError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

const view = (job: Job) => ({
  id: job.id, state: job.state, source: job.source, attempts: job.attempts, error: job.error,
  // Unsigned files are never offered.
  artifacts: job.state === 'COMPLETED' ? job.artifacts : [], createdAt: job.created_at, finishedAt: job.finished_at,
  cancelRequested: job.cancel_requested, metrics: job.metrics, explanation: job.explanation,
});

export async function buildApp(config: Config) {
  const store = new Store(config.databaseUrl);
  const logs = new Logs(config.redisUrl);
  const queue = buildQueue(config);
  const storage = createStorage(config);
  await store.migrate();
  await storage.init();

  const app = Fastify({ bodyLimit: 16 * 1024, forceCloseConnections: true });
  await app.register(cookie, { secret: config.cookieSecret ?? randomBytes(32).toString('hex') });
  await app.register(multipart, { limits: { files: 1, fields: 4, fileSize: config.maxUploadBytes } });
  await app.register(fastifyStatic, { root: fileURLToPath(new URL('../public/', import.meta.url)) });

  app.addHook('onRequest', async (_request, reply) => {
    reply.header('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
  });
  app.setErrorHandler((error: Error & { statusCode?: number }, _request, reply) => {
    const status = error instanceof UploadError ? 422 : error.statusCode ?? 500;
    if (status >= 500) console.error(error);
    reply.status(status).send({ error: status >= 500 ? 'something went wrong on the server' : error.message });
  });

  const owners = () => [...config.tokens.values()];

  function ownerForToken(token: string): string | undefined {
    for (const [known, owner] of config.tokens) {
      if (timingSafeEqual(digest(token), digest(known))) return owner;
    }
    return undefined;
  }

  function requireOwner(request: FastifyRequest): string {
    const bearer = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1];
    if (bearer) {
      const owner = ownerForToken(bearer);
      if (owner) return owner;
    } else {
      const signed = request.cookies.apkf_session;
      const session = signed ? request.unsignCookie(signed) : undefined;
      // Cookies are sent by the browser on its own, so also check where the request came from.
      const origin = request.headers.origin;
      const sameOrigin = !origin || URL.parse(origin)?.host === request.headers.host;
      // An owner removed from the configuration loses access at once.
      if (session?.valid && session.value && sameOrigin && owners().includes(session.value)) {
        return session.value;
      }
    }
    throw new HttpError(401, 'sign in first');
  }

  async function ownedJob(request: FastifyRequest): Promise<Job> {
    const owner = requireOwner(request);
    const { id } = request.params as { id: string };
    const job = UUID.test(id) ? await store.get(id) : undefined;
    // Someone else's job looks the same as a missing one.
    if (!job || job.owner !== owner) throw new HttpError(404, 'no such job');
    return job;
  }

  app.get('/healthz', async () => {
    await store.pool.query('SELECT 1');
    await logs.redis.ping();
    return { ok: true };
  });

  const attempts = new Map<string, number>();
  const resetAttempts = setInterval(() => attempts.clear(), 60_000);
  app.post('/api/session', async (request, reply) => {
    const count = (attempts.get(request.ip) ?? 0) + 1;
    attempts.set(request.ip, count);
    if (count > 10) throw new HttpError(429, 'too many attempts; wait a minute');
    const token = (request.body as { token?: unknown } | null)?.token;
    const owner = typeof token === 'string' ? ownerForToken(token) : undefined;
    if (!owner) throw new HttpError(401, 'that invite token is not valid');
    reply.setCookie('apkf_session', owner, {
      signed: true, httpOnly: true, sameSite: 'strict', secure: config.secureCookie, path: '/', maxAge: 12 * 3600,
    });
    return { owner };
  });
  app.delete('/api/session', async (_request, reply) => {
    reply.clearCookie('apkf_session', { path: '/' });
    return {};
  });

  // Uploads still being received count too, or parallel requests would pass the limit.
  const uploading = new Map<string, number>();

  async function receive(request: FastifyRequest, zip: string): Promise<{ label: string; subPath?: string }> {
    if (request.isMultipart()) {
      let name: string | undefined;
      let subPath: string | undefined;
      for await (const part of request.parts()) {
        if (part.type === 'file') {
          await pipeline(part.file, createWriteStream(zip));
          if (part.file.truncated) throw new HttpError(413, 'the zip file is too large');
          name = part.filename.slice(0, 100);
        } else if (part.fieldname === 'path') {
          subPath = String(part.value) || undefined;
        }
      }
      if (!name) throw new HttpError(400, 'attach a zip file');
      return { label: `zip: ${name}${subPath ? ` (${subPath})` : ''}`, subPath };
    }
    const body = (request.body ?? {}) as { repo?: unknown; ref?: unknown; path?: unknown };
    if (typeof body.repo !== 'string') throw new HttpError(400, 'send a zip file or a repo address');
    const ref = typeof body.ref === 'string' && body.ref ? body.ref : undefined;
    const subPath = typeof body.path === 'string' && body.path ? body.path : undefined;
    await downloadRepo(archiveUrl(body.repo, ref), zip, config.maxUploadBytes);
    const short = body.repo.replace('https://github.com/', '');
    return { label: `${short}${ref ? `@${ref}` : ''}${subPath ? ` (${subPath})` : ''}`, subPath };
  }

  app.post('/api/jobs', async (request, reply) => {
    const owner = requireOwner(request);
    const full = 'you already have the maximum number of builds waiting or running';
    const pending = uploading.get(owner) ?? 0;
    uploading.set(owner, pending + 1);
    const id = randomUUID();
    const dir = jobDir(config, id);
    try {
      if ((await store.activeCount(owner)) + pending >= config.maxActivePerOwner) throw new HttpError(429, full);
      const zip = join(dir, 'upload.zip');
      await mkdir(dir, { recursive: true });
      const { label, subPath } = await receive(request, zip);

      const source = join(dir, 'source');
      await extractZip(zip, source);
      await rm(zip);
      const root = await findProjectRoot(source, subPath);
      await preflight(root);
      await writeFile(join(dir, 'project'), relative(source, root));

      if (!(await store.create(id, owner, label, config.maxActivePerOwner))) throw new HttpError(429, full);
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw error;
    } finally {
      uploading.set(owner, (uploading.get(owner) ?? 1) - 1);
    }
    // If this fails, the worker's reconcile step finds the queued row and adds it.
    await enqueue(queue, config, id);
    reply.status(201);
    return view((await store.get(id))!);
  });

  // Server-wide figures, not per owner: this is an invite-only deployment.
  app.get('/api/metrics', async (request) => {
    requireOwner(request);
    return store.summary(config.metricsWindowHours);
  });

  // The scrape endpoint takes its own token, so a monitoring system needs no invite.
  app.get('/metrics', async (request, reply) => {
    const bearer = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1];
    // Both sides are hashed first, so the comparison is constant time whatever the length.
    const scraper = config.metricsToken && bearer
      && timingSafeEqual(digest(bearer), digest(config.metricsToken));
    if (!scraper) requireOwner(request);
    reply.header('Content-Type', 'text/plain; version=0.0.4; charset=utf-8');
    return prometheus(await store.summary(config.metricsWindowHours));
  });

  app.get('/api/jobs', async (request) => (await store.list(requireOwner(request))).map(view));
  app.get('/api/jobs/:id', async (request) => view(await ownedJob(request)));

  app.post('/api/jobs/:id/cancel', async (request) => {
    const job = await ownedJob(request);
    const result = await store.cancel(job.id);
    if (result === 'finished') throw new HttpError(409, 'that build has already finished');
    if (result === 'cancelled') {
      await (await queue.getJob(job.id))?.remove().catch(() => {});
      await logs.end(job.id, 'CANCELLED');
    }
    return view((await store.get(job.id))!);
  });

  const watching = new Map<string, number>();
  let closing = false;
  app.get('/api/jobs/:id/events', async (request, reply: FastifyReply) => {
    const job = await ownedJob(request);
    const open = watching.get(job.owner) ?? 0;
    if (open >= 5) throw new HttpError(429, 'too many log windows are open');
    watching.set(job.owner, open + 1);

    const header = String(request.headers['last-event-id'] ?? '');
    let after = /^\d{1,15}-\d{1,10}$/.test(header) ? header : '0-0';
    reply.hijack();
    const response = reply.raw;
    response.writeHead(200, {
      'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    });
    let connected = true;
    response.on('close', () => { connected = false; });
    const state = (value: string) => response.write(`event: state\ndata: ${value}\n\n`);
    let beat = Date.now();
    try {
      while (connected && !closing) {
        const entries = await logs.read(job.id, after);
        for (const entry of entries) {
          after = entry.id;
          if (entry.end) {
            response.write(`id: ${entry.id}\n`);
            state(entry.end);
            return;
          }
          response.write(`id: ${entry.id}\nevent: log\ndata: ${entry.line}\n\n`);
        }
        if (entries.length > 0) continue;
        const current = await store.get(job.id);
        // Covers a finished job whose log has expired or lost its end marker.
        if (current && isTerminal(current.state) && Date.now() - (current.finished_at?.getTime() ?? 0) > 5000) {
          state(current.state);
          return;
        }
        if (Date.now() - beat > 15_000) {
          response.write(': ping\n\n');
          beat = Date.now();
        }
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    } catch (error) {
      console.error('events:', (error as Error).message);
    } finally {
      watching.set(job.owner, (watching.get(job.owner) ?? 1) - 1);
      response.end();
    }
  });

  async function sendFile(reply: FastifyReply, path: string, type: string, name: string) {
    const info = await stat(path).catch(() => undefined);
    if (!info) throw new HttpError(404, 'that file is no longer available');
    reply.header('Content-Type', type).header('Content-Length', info.size)
      .header('Content-Disposition', `attachment; filename="${name}"`);
    return reply.send(createReadStream(path));
  }

  app.get('/api/jobs/:id/log', async (request, reply) => {
    const job = await ownedJob(request);
    return sendFile(reply, join(jobDir(config, job.id), 'build.log'), 'text/plain; charset=utf-8', 'build.log');
  });
  app.get('/api/jobs/:id/artifacts/:name', async (request, reply) => {
    const job = await ownedJob(request);
    const { name } = request.params as { name: string };
    // Only names the worker recorded can be downloaded.
    const artifact = view(job).artifacts.find((a) => a.name === name);
    if (!artifact) throw new HttpError(404, 'no such file');
    const file = await storage.open(signedKey(job.id, artifact.name));
    if (!file) throw new HttpError(404, 'that file is no longer available');
    reply.header('Content-Type', 'application/vnd.android.package-archive').header('Content-Length', file.size)
      .header('Content-Disposition', `attachment; filename="${artifact.name}"`);
    return reply.send(file.stream);
  });

  app.addHook('preClose', async () => { closing = true; });
  app.addHook('onClose', async () => {
    clearInterval(resetAttempts);
    await queue.close();
    storage.close();
    await logs.close();
    await store.close();
  });
  return app;
}
