// The only component that can read signing keys. It takes unsigned APKs from
// storage, signs them with the key for (owner, package name), and stores them.
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Worker } from 'bullmq';
import { BadApk, type ApkTool, type Keystore } from './apktool.ts';
import type { Config } from './config.ts';
import { Store, type Artifact, type Job, type SignedArtifact } from './db.ts';
import { Logs } from './logs.ts';
import { signQueueName } from './queue.ts';
import { createStorage, signedKey, unsignedKey } from './storage.ts';
import { seal, unseal } from './vault.ts';
import { jobDir } from './worker.ts';

export const ALIAS = 'apkf';

/** A stored key this signer cannot use. Retrying would not help. */
class BadKey extends Error {}
export const keyContext = (owner: string, packageName: string, field: 'keystore' | 'password') =>
  JSON.stringify([owner, packageName, field]);

export async function sha256(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

export async function startSigner(config: Config, tool: ApkTool, masterKey: Buffer) {
  const store = new Store(config.databaseUrl);
  const logs = new Logs(config.redisUrl);
  const storage = createStorage(config);
  await store.migrate();
  await storage.init();

  async function say(id: string, line: string) {
    await logs.append(id, [line]);
    await mkdir(jobDir(config, id), { recursive: true });
    await appendFile(join(jobDir(config, id), 'build.log'), `${line}\n`);
  }

  async function keyFor(owner: string, packageName: string): Promise<Keystore> {
    let record = await store.getKey(owner, packageName);
    if (!record) {
      const password = randomBytes(24).toString('hex');
      const data = await tool.createKey(packageName, ALIAS, password);
      const cert = await tool.fingerprint({ data, alias: ALIAS, password });
      await store.addKey(owner, packageName, {
        alias: ALIAS,
        keystore: seal(masterKey, data, keyContext(owner, packageName, 'keystore')),
        password: seal(masterKey, Buffer.from(password), keyContext(owner, packageName, 'password')),
        cert_sha256: cert,
      });
      record = (await store.getKey(owner, packageName))!;
    }
    try {
      return {
        alias: record.alias,
        data: unseal(masterKey, record.keystore, keyContext(owner, packageName, 'keystore')),
        password: unseal(masterKey, record.password, keyContext(owner, packageName, 'password')).toString(),
      };
    } catch {
      throw new BadKey(`the stored key for ${packageName} cannot be opened with this APKF_MASTER_KEY`);
    }
  }

  async function signOne(job: Job, unsigned: Artifact, work: string): Promise<SignedArtifact> {
    const input = join(work, 'unsigned.apk');
    const aligned = join(work, 'aligned.apk');
    const output = join(work, 'signed.apk');
    await storage.fetch(unsignedKey(job.id, unsigned.name), input);
    if ((await sha256(input)) !== unsigned.sha256) throw new BadApk('the APK changed after the build');
    const info = await tool.prepare(input, aligned);
    const certSha256 = await tool.sign(await keyFor(job.owner, info.package), aligned, output);
    const name = unsigned.name.replace('-unsigned', '');
    await storage.put(signedKey(job.id, name), output);
    await say(job.id, `signed ${name} (${info.package}) with certificate ${certSha256}`);
    return { ...info, name, certSha256, size: (await stat(output)).size, sha256: await sha256(output) };
  }

  async function finishUnsigned(job: Job, state: 'FAILED' | 'CANCELLED', error?: string) {
    if (await store.finish(job.id, job.attempts, state, { error })) await logs.end(job.id, state);
    await storage.remove(`unsigned/${job.id}`);
    await storage.remove(`signed/${job.id}`);
  }

  async function process(id: string): Promise<void> {
    const job = await store.claimSign(id, config.maxAttempts);
    if (!job) {
      const current = await store.get(id);
      if (current?.state === 'SIGNING') await finishUnsigned(current, 'FAILED', 'signing failed repeatedly');
      return;
    }
    if (job.cancel_requested) return finishUnsigned(job, 'CANCELLED');

    const work = await mkdtemp(join(tmpdir(), 'apkf-sign-'));
    try {
      const signed: SignedArtifact[] = [];
      for (const unsigned of job.artifacts) signed.push(await signOne(job, unsigned, work));
      if (!(await store.complete(id, job.attempts, signed))) return finishUnsigned(job, 'CANCELLED');
      await logs.end(id, 'COMPLETED');
      await storage.remove(`unsigned/${id}`);
    } catch (error) {
      // Details stay in the signer's console; the user gets a plain reason.
      console.error(`signing ${id}:`, (error as Error).message);
      if (error instanceof BadApk) return finishUnsigned(job, 'FAILED', 'the APK could not be signed');
      if (error instanceof BadKey) {
        return finishUnsigned(job, 'FAILED', 'the signing key for this app cannot be opened; check the signer');
      }
      if (job.sign_attempts >= config.maxAttempts) return finishUnsigned(job, 'FAILED', 'signing failed repeatedly');
      throw error; // BullMQ tries again
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }

  const worker = new Worker<{ id: string }>(signQueueName(config), (job) => process(job.data.id), {
    connection: { url: config.redisUrl, maxRetriesPerRequest: null },
    concurrency: 1,
    lockDuration: config.lockDurationMs,
    stalledInterval: Math.max(1000, config.lockDurationMs / 2),
    maxStalledCount: config.maxAttempts,
  });
  worker.on('error', (error) => console.error('signer:', error.message));
  await worker.waitUntilReady();

  return {
    async close() {
      await worker.close();
      storage.close();
      await logs.close();
      await store.close();
    },
  };
}
