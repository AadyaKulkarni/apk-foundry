// API, queue and worker against real Redis and Postgres (docker compose up -d).
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { Store } from '../src/db.ts';
import type { Summary } from '../src/metrics.ts';
import { buildQueue, enqueue, signQueueName } from '../src/queue.ts';
import { startSigner } from '../src/signer.ts';
import { startWorker } from '../src/worker.ts';
import { DEFAULT_PACKAGE, fakeApkTool, fakeRunner } from './fake.ts';
import { testDatabaseUrl } from './testdb.ts';
import { project, zipOf } from './zips.ts';

const ALICE = 'alice-token-0123456789';
const BOB = 'bob-token-0123456789ab';
const env = {
  ...process.env,
  DATABASE_URL: await testDatabaseUrl(),
  APKF_TOKENS: `alice:${ALICE},bob:${BOB}`,
  APKF_QUEUE: `apkf-test-${randomUUID().slice(0, 8)}`,
  APKF_DATA_DIR: await mkdtemp(join(tmpdir(), 'apkf-it-')),
  APKF_METRICS_TOKEN: 'scrape-token-0123456789',
};
const config: Config = { ...loadConfig(env), lockDurationMs: 2000, reconcileMs: 1000 };

let app: Awaited<ReturnType<typeof buildApp>>;
let base: string;
let worker: Awaited<ReturnType<typeof startWorker>> | undefined;
let signer: Awaited<ReturnType<typeof startSigner>> | undefined;
const masterKey = randomBytes(32);
const store = new Store(config.databaseUrl);

beforeAll(async () => {
  app = await buildApp(config);
  base = await app.listen({ host: '127.0.0.1', port: 0 });
});
async function emptyQueue(name = config.queueName) {
  const queue = buildQueue(config, name);
  await queue.obliterate({ force: true });
  await queue.close();
}
beforeEach(async () => {
  await worker?.close();
  await signer?.close();
  worker = undefined;
  signer = undefined;
  await emptyQueue();
  await emptyQueue(signQueueName(config));
  await store.pool.query('DELETE FROM jobs');
  await store.pool.query('DELETE FROM signing_keys');
});
afterAll(async () => {
  await worker?.close();
  await signer?.close();
  await app.close();
  await store.close();
  await rm(config.dataDir, { recursive: true, force: true });
});

const startBuilder = async () => { worker = await startWorker(config, fakeRunner); };
const startSigning = async () => { signer = await startSigner(config, fakeApkTool, masterKey); };
const startFake = async () => { await startSigning(); await startBuilder(); };
const as = (token: string) => ({ Authorization: `Bearer ${token}` });
const call = (path: string, token = ALICE, init: RequestInit = {}) =>
  fetch(base + path, { ...init, headers: { ...as(token), ...init.headers } });

async function upload(behaviour: string, token = ALICE) {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(await zipOf(project(behaviour)))]), 'demo.zip');
  return call('/api/jobs', token, { method: 'POST', body: form });
}
async function submit(behaviour: string): Promise<string> {
  const response = await upload(behaviour);
  expect(response.status).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

async function waitFor(id: string, state: string, ms = 20_000) {
  for (const end = Date.now() + ms; ;) {
    const job = (await (await call(`/api/jobs/${id}`)).json()) as
      { state: string; attempts: number; error: string | null;
        artifacts: { name: string; package: string; certSha256: string }[] };
    if (job.state === state) return job;
    if (Date.now() > end) throw new Error(`job is ${job.state}, expected ${state}`);
    await sleep(100);
  }
}

/** Reads server-sent events until `stop` says enough or the stream ends. */
async function events(id: string, lastId?: string, stop?: (seen: { id: string; event: string; data: string }[]) => boolean) {
  const abort = new AbortController();
  const response = await call(`/api/jobs/${id}/events`, ALICE,
    { signal: abort.signal, headers: lastId ? { 'Last-Event-ID': lastId } : {} });
  const seen: { id: string; event: string; data: string }[] = [];
  let buffer = '';
  const decoder = new TextDecoder();
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    const blocks = buffer.split('\n\n');
    buffer = blocks.pop()!;
    for (const block of blocks) {
      const field = (name: string) => new RegExp(`^${name}: (.*)$`, 'm').exec(block)?.[1] ?? '';
      if (field('event')) seen.push({ id: field('id'), event: field('event'), data: field('data') });
    }
    if (stop?.(seen)) break;
  }
  abort.abort();
  return seen;
}

describe('access', () => {
  it('needs a valid token', async () => {
    expect((await fetch(`${base}/api/jobs`)).status).toBe(401);
    expect((await call('/api/jobs', 'wrong-token-000000000')).status).toBe(401);
  });

  it('hides one user\'s jobs from another', async () => {
    const id = await submit('ok');
    for (const path of ['', '/log', '/events', '/artifacts/app-release.apk']) {
      expect((await call(`/api/jobs/${id}${path}`, BOB)).status).toBe(404);
    }
    expect((await call(`/api/jobs/${id}/cancel`, BOB, { method: 'POST' })).status).toBe(404);
    expect(await (await call('/api/jobs', BOB)).json()).toEqual([]);
  });

  it('signs in with a cookie and refuses requests from other sites', async () => {
    const login = await fetch(`${base}/api/session`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: ALICE }),
    });
    const cookie = login.headers.get('set-cookie')!;
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(cookie).not.toContain(ALICE);
    const headers = { Cookie: cookie.split(';')[0] };
    expect((await fetch(`${base}/api/jobs`, { headers })).status).toBe(200);
    for (const Origin of ['https://evil.test', 'null']) {
      expect((await fetch(`${base}/api/jobs`, { headers: { ...headers, Origin } })).status).toBe(401);
    }
  });

  it('limits unfinished builds per user, also for parallel uploads', async () => {
    const statuses = await Promise.all(Array.from({ length: 8 }, () => upload('ok').then((r) => r.status)));
    expect(statuses.filter((s) => s === 201).length).toBeLessThanOrEqual(3);
    expect(statuses).toContain(429);
    expect((await upload('ok', BOB)).status).toBe(201);
  });

  it('rejects unbuildable and oversized uploads before queueing', async () => {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(await zipOf([{ name: 'a.txt' }]))]), 'x.zip');
    const response = await call('/api/jobs', ALICE, { method: 'POST', body: form });
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: expect.stringContaining('not a Gradle project') });

    const big = new FormData();
    big.append('file', new Blob([new Uint8Array(config.maxUploadBytes + 1)]), 'big.zip');
    expect((await call('/api/jobs', ALICE, { method: 'POST', body: big })).status).toBe(413);
    expect(await (await call('/api/jobs')).json()).toEqual([]);
  });
});

describe('builds', () => {
  it('runs a build, streams its log and serves the signed APK', async () => {
    await startFake();
    const id = await submit('ok');
    const seen = await events(id);
    expect(seen.map((e) => e.data)).toEqual(['fake build: ok', 'project kind: gradle', 'BUILD SUCCESSFUL',
      'peak memory: 1234 MiB', 'OK in 7s.',
      'build finished; waiting for the signer', expect.stringMatching(/^signed app-release\.apk/), 'COMPLETED']);
    const job = await waitFor(id, 'COMPLETED');
    expect(job.artifacts).toEqual([expect.objectContaining({ name: 'app-release.apk', package: DEFAULT_PACKAGE })]);
    const apk = await call(`/api/jobs/${id}/artifacts/${job.artifacts[0].name}`);
    expect(await apk.text()).toBe(`apk:${DEFAULT_PACKAGE}\nsigned with ${job.artifacts[0].certSha256}`);
    expect((await call(`/api/jobs/${id}/artifacts/app-release-unsigned.apk`)).status).toBe(404);
    expect(await (await call(`/api/jobs/${id}/log`)).text()).toContain('BUILD SUCCESSFUL');
    expect((await call(`/api/jobs/${id}/artifacts/SHA256SUMS`)).status).toBe(404);
  });

  it('resumes a log stream without repeating or losing lines', async () => {
    await startFake();
    const id = await submit('slow');
    const first = await events(id, undefined, (seen) => seen.length >= 5);
    const rest = await events(id, first.at(-1)!.id, (seen) => seen.length >= 5);
    const lines = [...first, ...rest].map((e) => e.data);
    const steps = lines.filter((l) => l.startsWith('step ')).map((l) => Number(l.slice(5)));
    expect(steps).toEqual(steps.map((_, i) => i));
    await call(`/api/jobs/${id}/cancel`, ALICE, { method: 'POST' });
    await waitFor(id, 'CANCELLED');
  });

  it('cancels a queued build and a running build', async () => {
    const queued = await submit('ok');
    expect((await call(`/api/jobs/${queued}/cancel`, ALICE, { method: 'POST' })).status).toBe(200);
    await waitFor(queued, 'CANCELLED');
    expect((await call(`/api/jobs/${queued}/cancel`, ALICE, { method: 'POST' })).status).toBe(409);

    await startFake();
    const running = await submit('slow');
    await waitFor(running, 'BUILDING');
    await call(`/api/jobs/${running}/cancel`, ALICE, { method: 'POST' });
    await waitFor(running, 'CANCELLED');
  });

  it.each([
    ['fail', 'FAILED', 1],
    ['timeout', 'TIMED_OUT', 1],
    ['flaky', 'COMPLETED', 2],
    ['broken', 'FAILED', 3],
  ])('a "%s" build ends %s after %i attempt(s)', async (behaviour, state, attempts) => {
    await startFake();
    const job = await waitFor(await submit(behaviour), state);
    expect(job.attempts).toBe(attempts);
  });

  it('never stores secrets printed by a build', async () => {
    await startFake();
    const id = await submit('secret');
    await waitFor(id, 'COMPLETED');
    const log = await (await call(`/api/jobs/${id}/log`)).text();
    const streamed = JSON.stringify(await events(id));
    for (const text of [log, streamed]) {
      expect(text).toContain('[redacted]');
      expect(text).not.toMatch(/hunter2|ghp_/);
    }
  });
});

describe('metrics and explanations', () => {
  const metrics = async (id: string) => ((await (await call(`/api/jobs/${id}`)).json()) as
    { metrics: Record<string, unknown>; explanation: { summary: string; source: string } | null });

  it('records what a build cost, and aggregates it', async () => {
    await startFake();
    const id = await submit('downloads');
    await waitFor(id, 'COMPLETED');
    expect((await metrics(id)).metrics).toMatchObject({
      kind: 'gradle', buildSeconds: 7, peakMemoryMiB: 1234,
      registryRequests: 1, registryBytes: 4096, deniedRequests: 1,
      hosts: ['repo.maven.apache.org'], cached: false,
    });

    const summary = (await (await call('/api/metrics')).json()) as Summary;
    expect(summary.jobs).toMatchObject({ total: 1, byState: { COMPLETED: 1 } });
    expect(summary.byKind).toEqual([expect.objectContaining({ kind: 'gradle', builds: 1, peakMemoryMiB: 1234 })]);
    expect(summary.byKind[0].buildSeconds.p50).toBe(7);
    expect(summary.cache).toEqual({ gradleBuilds: 1, servedFromCache: 0, hitRate: 0 });
    expect(summary.egress).toMatchObject({ registryRequests: 1, deniedRequests: 1 });
    expect(summary.endToEnd.p50).toBeGreaterThanOrEqual(0);
  });

  it('counts a build that reached no registry as served from the cache', async () => {
    await startFake();
    await waitFor(await submit('ok'), 'COMPLETED');
    const summary = (await (await call('/api/metrics')).json()) as Summary;
    expect(summary.cache).toEqual({ gradleBuilds: 1, servedFromCache: 1, hitRate: 1 });
  });

  it('explains a failed build from its log', async () => {
    await startFake();
    const id = await submit('compile-error');
    await waitFor(id, 'FAILED');
    expect((await metrics(id)).explanation).toEqual({
      summary: expect.stringContaining('Java does not compile: Main.java line 12'),
      evidence: expect.stringContaining('cannot find symbol'),
      source: 'rules',
    });
  });

  it('says nothing about a failure it cannot read', async () => {
    await startFake();
    const id = await submit('fail');
    await waitFor(id, 'FAILED');
    expect((await metrics(id)).explanation).toBeNull();
  });

  it('serves the Prometheus format to a scraper, and to nobody else', async () => {
    await startFake();
    await waitFor(await submit('ok'), 'COMPLETED');
    const scrape = await fetch(`${base}/metrics`, { headers: as('scrape-token-0123456789') });
    expect(scrape.status).toBe(200);
    expect(scrape.headers.get('content-type')).toContain('text/plain');
    expect(await scrape.text()).toContain('apkf_jobs_total{state="COMPLETED"} 1');
    expect((await fetch(`${base}/metrics`)).status).toBe(401);
    expect((await call('/metrics', 'wrong-token-000000000')).status).toBe(401);
    expect((await call('/metrics')).status).toBe(200);
  });
});

describe('recovery', () => {
  it('rebuilds a queued job after the queue loses it', async () => {
    const id = await submit('ok');
    await emptyQueue();
    await startFake();
    await waitFor(id, 'COMPLETED');
  });

  it('retries a build whose worker was killed', async () => {
    const start = () => new Promise<ChildProcess>((resolve, reject) => {
      const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./fake-worker.ts', import.meta.url))],
        { env, stdio: ['ignore', 'pipe', 'inherit'] });
      child.stdout!.on('data', (text) => String(text).includes('ready') && resolve(child));
      child.on('error', reject);
    });
    await startSigning();
    const first = await start();
    const id = await submit('hang-first');
    await waitFor(id, 'BUILDING');
    first.kill('SIGKILL');
    const second = await start();
    try {
      const job = await waitFor(id, 'COMPLETED', 30_000);
      expect(job.attempts).toBe(2);
    } finally {
      second.kill('SIGKILL');
    }
  });
});

describe('signing', () => {
  const certificate = async (behaviour: string, token = ALICE) => {
    const response = await upload(behaviour, token);
    const { id } = (await response.json()) as { id: string };
    for (const end = Date.now() + 20_000; ;) {
      const job = (await (await call(`/api/jobs/${id}`, token)).json()) as { state: string; artifacts: { certSha256: string }[] };
      if (job.state === 'COMPLETED') return job.artifacts[0].certSha256;
      if (Date.now() > end) throw new Error(`job is ${job.state}`);
      await sleep(100);
    }
  };

  it('reuses one key per user and package, so updates install', async () => {
    await startFake();
    const first = await certificate('ok');
    expect(await certificate('ok')).toBe(first);
    expect(await certificate('pkg:com.example.other')).not.toBe(first);
    expect(await certificate('ok', BOB)).not.toBe(first);
    const { rows } = await store.pool.query('SELECT keystore, password FROM signing_keys');
    expect(rows).toHaveLength(3);
    for (const row of rows) expect(row.keystore.toString('latin1')).not.toContain('fake key');
  });

  it('cannot use stored keys with a different master key', async () => {
    await startFake();
    await certificate('ok');
    await signer!.close();
    signer = await startSigner(config, fakeApkTool, randomBytes(32));
    const job = await waitFor(await submit('ok'), 'FAILED', 30_000);
    expect(job.error).toContain('signing key');
  });

  it('holds a built job until the signer runs, and offers nothing before', async () => {
    await startBuilder();
    const id = await submit('ok');
    expect((await waitFor(id, 'SIGNING')).artifacts).toEqual([]);
    expect((await call(`/api/jobs/${id}/artifacts/app-release-unsigned.apk`)).status).toBe(404);
    // A build message delivered again must not disturb a job that is being signed.
    const queue = buildQueue(config);
    await enqueue(queue, config, id);
    await sleep(1000);
    await queue.close();
    expect((await waitFor(id, 'SIGNING')).attempts).toBe(1);
    await startSigning();
    await waitFor(id, 'COMPLETED');
  });

  it('cancels a job that is waiting to be signed', async () => {
    await startBuilder();
    const id = await submit('ok');
    await waitFor(id, 'SIGNING');
    await call(`/api/jobs/${id}/cancel`, ALICE, { method: 'POST' });
    await startSigning();
    await waitFor(id, 'CANCELLED');
  });

  it('queues the signing again if the queue loses it', async () => {
    await startBuilder();
    const id = await submit('ok');
    await waitFor(id, 'SIGNING');
    await emptyQueue(signQueueName(config));
    await startSigning();
    await waitFor(id, 'COMPLETED');
  });

  it.each([
    ['bad-apk', 'FAILED'],
    ['pkg:com.sign.flaky', 'COMPLETED'],
    ['pkg:com.sign.broken', 'FAILED'],
  ])('a "%s" signing ends %s', async (behaviour, state) => {
    await startFake();
    await waitFor(await submit(behaviour), state, 30_000);
  });
});
