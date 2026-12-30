// API, queue and worker against real Redis and Postgres (docker compose up -d).
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/api.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { Store } from '../src/db.ts';
import { buildQueue } from '../src/queue.ts';
import { startWorker } from '../src/worker.ts';
import { APK, fakeRunner } from './fake.ts';
import { project, zipOf } from './zips.ts';

const ALICE = 'alice-token-0123456789';
const BOB = 'bob-token-0123456789ab';
const env = {
  ...process.env,
  APKF_TOKENS: `alice:${ALICE},bob:${BOB}`,
  APKF_QUEUE: `apkf-test-${randomUUID().slice(0, 8)}`,
  APKF_DATA_DIR: await mkdtemp(join(tmpdir(), 'apkf-it-')),
};
const config: Config = { ...loadConfig(env), lockDurationMs: 2000, reconcileMs: 1000 };

let app: Awaited<ReturnType<typeof buildApp>>;
let base: string;
let worker: Awaited<ReturnType<typeof startWorker>> | undefined;
const store = new Store(config.databaseUrl);

beforeAll(async () => {
  app = await buildApp(config);
  base = await app.listen({ host: '127.0.0.1', port: 0 });
});
beforeEach(async () => {
  await worker?.close();
  worker = undefined;
  const queue = buildQueue(config);
  await queue.obliterate({ force: true });
  await queue.close();
  await store.pool.query('DELETE FROM jobs');
});
afterAll(async () => {
  await worker?.close();
  await app.close();
  await store.close();
  await rm(config.dataDir, { recursive: true, force: true });
});

const startFake = async () => { worker = await startWorker(config, fakeRunner); };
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
      { state: string; attempts: number; error: string | null; artifacts: { name: string }[] };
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
    for (const path of ['', '/log', '/events', '/artifacts/app-debug.apk']) {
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
  it('runs a build, streams its log and serves the APK', async () => {
    await startFake();
    const id = await submit('ok');
    const seen = await events(id);
    expect(seen.map((e) => e.data)).toEqual(['fake build: ok', 'BUILD SUCCESSFUL', 'COMPLETED']);
    const job = await waitFor(id, 'COMPLETED');
    const apk = await call(`/api/jobs/${id}/artifacts/${job.artifacts[0].name}`);
    expect(Buffer.from(await apk.arrayBuffer())).toEqual(APK);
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

describe('recovery', () => {
  it('rebuilds a queued job after the queue loses it', async () => {
    const id = await submit('ok');
    const queue = buildQueue(config);
    await queue.obliterate({ force: true });
    await queue.close();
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
