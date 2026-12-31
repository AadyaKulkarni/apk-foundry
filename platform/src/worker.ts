import { appendFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Worker } from 'bullmq';
import type { Config } from './config.ts';
import { isTerminal, Store, type Artifact, type State } from './db.ts';
import { explain } from './explain.ts';
import { parseBuildLog, parseEgress, type JobMetrics } from './metrics.ts';
import { Logs } from './logs.ts';
import { buildQueue, enqueue, signQueueName } from './queue.ts';
import type { Runner } from './runner.ts';
import { scrubber } from './scrub.ts';
import { createStorage, unsignedKey } from './storage.ts';

const MAX_LINES = 20_000;
/** Lines the build script prints about itself, kept for the metrics. */
const REPORTED = /^(?:project kind: |peak memory: |OK in \d|FAILED after \d)/;

export const jobDir = (config: Config, id: string) => join(config.dataDir, 'jobs', id);
// One output folder per attempt, so a leftover process cannot write into a newer one.
export const outDir = (config: Config, id: string, attempt: number) => join(jobDir(config, id), `out${attempt}`);
export const containerPrefix = (id: string) => `apkf-${id.replaceAll('-', '')}`;

/** What each runner exit code means for the job. Anything else is our own failure. */
export function outcome(code: number): { state: State; error?: string } | 'retry' {
  switch (code) {
    case 0: return { state: 'COMPLETED' };
    case 64: return { state: 'FAILED', error: 'the project cannot be built' };
    case 65: return { state: 'FAILED', error: 'the build failed; see the log' };
    case 70: return { state: 'FAILED', error: 'the sandbox stopped, usually because the build hit a resource limit' };
    case 124: return { state: 'TIMED_OUT', error: 'the build took too long' };
    case 130: return { state: 'CANCELLED' };
    case 137: return { state: 'FAILED', error: 'the build ran out of memory' };
    default: return 'retry';
  }
}

/** Collects scrubbed log lines and writes them out in batches. */
export function logWriter(logs: Logs, id: string, file: string, hidden: string) {
  const clean = scrubber();
  let pending: string[] = [];
  let count = 0;
  let chain = Promise.resolve();
  const flush = () => {
    const batch = pending;
    pending = [];
    if (batch.length) {
      chain = chain
        .then(async () => {
          await appendFile(file, batch.join('\n') + '\n');
          await logs.append(id, batch);
        })
        .catch((error) => console.error('log write:', error.message));
    }
    return chain;
  };
  const timer = setInterval(flush, 200);
  return {
    line(text: string) {
      count += 1;
      if (count <= MAX_LINES) pending.push(clean(text.replaceAll(hidden, '[data]')));
      else if (count === MAX_LINES + 1) pending.push('[log truncated: too many lines]');
    },
    async close() {
      clearInterval(timer);
      await flush();
    },
  };
}

async function readArtifacts(out: string): Promise<Artifact[]> {
  const sums = await readFile(join(out, 'SHA256SUMS'), 'utf8').catch(() => '');
  const artifacts: Artifact[] = [];
  for (const line of sums.split(/\r?\n/).filter(Boolean)) {
    const [sha256, name] = line.split(/\s+/);
    artifacts.push({ name, sha256, size: (await stat(join(out, name))).size });
  }
  return artifacts;
}

export async function startWorker(config: Config, runner: Runner) {
  const store = new Store(config.databaseUrl);
  const logs = new Logs(config.redisUrl);
  const queue = buildQueue(config);
  const signQueue = buildQueue(config, signQueueName(config));
  const storage = createStorage(config);
  await store.migrate();
  await storage.init();

  /** Ends a job that nothing is working on, and tells anyone watching. */
  async function abandon(id: string, error: string) {
    // Its containers would otherwise run forever.
    await runner.cleanup(containerPrefix(id)).catch((e) => console.error('cleanup:', e.message));
    const job = await store.get(id);
    const state = job?.cancel_requested ? 'CANCELLED' : 'FAILED';
    if (await store.abandon(id, state, state === 'FAILED' ? error : null)) await logs.end(id, state);
  }

  async function process(id: string): Promise<void> {
    const job = await store.claim(id, config.maxAttempts);
    if (!job) {
      const current = await store.get(id);
      // Already built: the signer has it, so make sure it is queued there.
      if (current?.state === 'SIGNING') await enqueue(signQueue, config, id);
      else if (current && !isTerminal(current.state)) await abandon(id, 'the build system gave up after repeated failures');
      return;
    }
    const attempt = job.attempts;
    const dir = jobDir(config, id);
    const out = outDir(config, id, attempt);
    const cancelFile = join(dir, 'cancel');
    await runner.cleanup(containerPrefix(id));
    await rm(out, { recursive: true, force: true });
    await rm(cancelFile, { force: true });
    await mkdir(out, { recursive: true });

    const writer = logWriter(logs, id, join(dir, 'build.log'), config.dataDir);
    if (attempt > 1) writer.line(`--- attempt ${attempt} ---`);
    const watch = setInterval(async () => {
      try {
        if ((await store.get(id))?.cancel_requested) await writeFile(cancelFile, '');
      } catch (error) {
        console.error('cancel watch:', (error as Error).message);
      }
    }, 500);

    let code: number;
    const reported: string[] = [];
    try {
      const project = (await readFile(join(dir, 'project'), 'utf8')).trim();
      code = await runner.run({
        project: join(dir, 'source', project),
        out,
        name: `${containerPrefix(id)}a${attempt}`,
        cancelFile,
        onLine(line) {
          if (reported.length < 20 && REPORTED.test(line)) reported.push(line);
          writer.line(line);
        },
      });
    } catch (error) {
      writer.line(`worker error: ${(error as Error).message}`);
      code = 2;
    } finally {
      clearInterval(watch);
    }

    // What the build cost. The proxy's log is read before it is removed with the rest.
    const egress = await readFile(join(out, 'egress.log'), 'utf8').catch(() => undefined);
    const metrics: JobMetrics = { ...parseBuildLog(reported), ...parseEgress(egress ?? '') };
    // A Gradle build that reached no registry was covered by the read-only cache.
    if (metrics.kind === 'gradle' && egress !== undefined) metrics.cached = metrics.registryRequests === 0;
    await store.recordMetrics(id, metrics).catch((error) => console.error('metrics:', error.message));

    // The runner's raw logs are unscrubbed, so they are not kept.
    await rm(join(out, 'build.log'), { force: true });
    await rm(join(out, 'egress.log'), { force: true });

    let result = outcome(code);
    if (result === 'retry') {
      if ((await store.get(id))?.cancel_requested) {
        result = { state: 'CANCELLED' };
      } else if (attempt < config.maxAttempts) {
        writer.line('the build system had a problem; trying again');
        await writer.close();
        await store.requeue(id, attempt);
        throw new Error(`runner exited ${code}`); // BullMQ schedules the retry
      } else {
        result = { state: 'FAILED', error: 'the build system failed repeatedly' };
      }
    }
    if (result.state === 'COMPLETED') {
      const unsigned = await readArtifacts(out);
      if (unsigned.length === 0) {
        result = { state: 'FAILED', error: 'the build produced no APK' };
      } else {
        for (const file of unsigned) await storage.put(unsignedKey(id, file.name), join(out, file.name));
        writer.line('build finished; waiting for the signer');
        await writer.close();
        if (await store.toSigning(id, attempt, unsigned)) {
          await enqueue(signQueue, config, id);
          await rm(join(dir, 'source'), { recursive: true, force: true });
          await rm(out, { recursive: true, force: true });
          return;
        }
        result = { state: 'CANCELLED' }; // cancelled between the build and the hand-over
      }
    }
    await writer.close();
    if (result.state === 'FAILED' || result.state === 'TIMED_OUT') {
      const log = await readFile(join(dir, 'build.log'), 'utf8').catch(() => '');
      const reason = log ? await explain(config, log, code) : undefined;
      if (reason) await store.recordExplanation(id, reason).catch((error) => console.error('explain:', error.message));
    }
    if (await store.finish(id, attempt, result.state, { exitCode: code, error: result.error })) {
      await logs.end(id, result.state);
      await rm(join(dir, 'source'), { recursive: true, force: true });
    }
  }

  /** Repairs jobs the queue lost, and removes old files. */
  async function reconcile() {
    for (const job of await store.unfinished(config.reconcileMs)) {
      if (job.state === 'SIGNING') {
        if (await signQueue.getJob(job.id)) continue;
        if (job.sign_attempts >= config.maxAttempts || job.cancel_requested) {
          await abandon(job.id, 'signing failed repeatedly');
        } else {
          await enqueue(signQueue, config, job.id);
        }
        continue;
      }
      if (await queue.getJob(job.id)) continue;
      if (job.attempts >= config.maxAttempts || job.cancel_requested) {
        await abandon(job.id, 'the build system gave up after repeated failures');
      } else if (job.state === 'QUEUED' || (await store.requeue(job.id, job.attempts))) {
        await enqueue(queue, config, job.id);
      }
    }
    const jobsDir = join(config.dataDir, 'jobs');
    for (const id of await readdir(jobsDir).catch(() => [] as string[])) {
      const age = Date.now() - (await stat(join(jobsDir, id))).mtimeMs;
      if (age < config.retentionHours * 3600_000) continue;
      const job = /^[0-9a-f-]{36}$/.test(id) ? await store.get(id) : undefined;
      if (job && !isTerminal(job.state)) continue;
      await storage.remove(`unsigned/${id}`);
      await storage.remove(`signed/${id}`);
      await rm(join(jobsDir, id), { recursive: true, force: true });
    }
  }

  const worker = new Worker<{ id: string }>(config.queueName, (job) => process(job.data.id), {
    connection: { url: config.redisUrl, maxRetriesPerRequest: null },
    concurrency: config.concurrency,
    // A dead worker stops renewing its lock and the job goes back to the queue.
    lockDuration: config.lockDurationMs,
    stalledInterval: Math.max(1000, config.lockDurationMs / 2),
    maxStalledCount: config.maxAttempts,
  });
  worker.on('error', (error) => console.error('worker:', error.message));

  const sweep = () => reconcile().catch((error) => console.error('reconcile:', error.message));
  const timer = setInterval(sweep, config.reconcileMs);
  await worker.waitUntilReady();

  return {
    reconcile,
    async close() {
      clearInterval(timer);
      await worker.close();
      await queue.close();
      await signQueue.close();
      storage.close();
      await logs.close();
      await store.close();
    },
  };
}
