// The whole platform with real Docker: npm run e2e (needs `docker compose up -d`
// and both build images). E2E_REF picks the commit used for the GitHub case.
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { zipOf, type Item } from './zips.ts';

const platform = fileURLToPath(new URL('../', import.meta.url));
const token = `e2e-${randomUUID()}`;
const port = 18080;
const dataDir = await mkdtemp(join(tmpdir(), 'apkf-e2e-'));
const env = {
  ...process.env,
  APKF_TOKENS: `e2e:${token}`,
  APKF_PORT: String(port),
  APKF_QUEUE: `apkf-e2e-${randomUUID().slice(0, 8)}`,
  APKF_DATA_DIR: dataDir,
};
const base = `http://127.0.0.1:${port}`;
const auth = { Authorization: `Bearer ${token}` };

const children: ChildProcess[] = [];
function start(script: string): ChildProcess {
  const child = spawn(process.execPath, ['--import', 'tsx', `src/${script}`], { cwd: platform, env, stdio: 'inherit' });
  children.push(child);
  return child;
}

const get = async (path: string) => {
  const response = await fetch(base + path, { headers: auth });
  assert.equal(response.status, 200, path);
  return response;
};
interface Job { id: string; state: string; attempts: number; error: string | null; artifacts: { name: string; sha256: string }[] }
const job = async (id: string) => (await (await get(`/api/jobs/${id}`)).json()) as Job;
const log = async (id: string) => (await get(`/api/jobs/${id}/log`)).text();

async function submit(init: RequestInit): Promise<string> {
  const response = await fetch(`${base}/api/jobs`, { ...init, method: 'POST', headers: { ...auth, ...init.headers } });
  const body = (await response.json()) as Job & { error?: string };
  assert.equal(response.status, 201, body.error ?? '');
  return body.id;
}

async function files(dir: string, prefix: string): Promise<Item[]> {
  const items: Item[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (['build', '.gradle'].includes(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) items.push(...(await files(path, `${prefix}${entry.name}/`)));
    else items.push({ name: prefix + entry.name, content: await readFile(path) });
  }
  return items;
}

async function uploadZip(items: Item[]) {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(await zipOf(items))]), 'project.zip');
  return submit({ body: form });
}

async function until(what: string, check: () => Promise<boolean>, seconds: number) {
  for (const end = Date.now() + seconds * 1000; !(await check());) {
    if (Date.now() > end) throw new Error(`gave up waiting for ${what}`);
    await sleep(1000);
  }
}
const finished = (id: string) => until(`job ${id}`, async () =>
  ['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT'].includes((await job(id)).state), 900);

const containers = () => execFileSync('docker', ['ps', '-aq', '--filter', 'name=apkf-']).toString().trim();
const networks = () => execFileSync('docker', ['network', 'ls', '-q', '--filter', 'name=apkf-']).toString().trim();
const running = async (id: string) => (await log(id).catch(() => '')).includes('> Task') || containers().includes('\n');

async function expectApk(id: string) {
  await finished(id);
  const result = await job(id);
  assert.equal(result.state, 'COMPLETED', `${result.error}\n${await log(id)}`);
  assert.ok(result.artifacts.length > 0);
  for (const artifact of result.artifacts) {
    const bytes = Buffer.from(await (await get(`/api/jobs/${id}/artifacts/${artifact.name}`)).arrayBuffer());
    assert.equal(createHash('sha256').update(bytes).digest('hex'), artifact.sha256);
    assert.equal(bytes.subarray(0, 2).toString(), 'PK');
  }
  return result;
}

function passed(what: string) {
  console.log(`PASS  ${what}`);
}

try {
  start('api-main.ts');
  let worker = start('worker-main.ts');
  await until('the API', async () => (await fetch(`${base}/healthz`).catch(() => undefined))?.ok === true, 60);
  const sample = await files(join(platform, '../samples/hello-java'), 'hello-java/');

  const first = await uploadZip(sample);
  const stream = await (await get(`/api/jobs/${first}/events`)).text();
  assert.match(stream, /BUILD SUCCESSFUL/);
  assert.match(stream, /data: COMPLETED/);
  assert.ok(!stream.includes(dataDir), 'the log shows a server path');
  await expectApk(first);
  passed('zip upload builds, streams its log and returns a matching APK');

  await expectApk(await submit({
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      repo: 'https://github.com/AadyaKulkarni/apk-foundry',
      ref: process.env.E2E_REF || 'main',
      path: 'samples/hello-kotlin',
    }),
  }));
  passed('GitHub repository builds');

  const broken = sample.map((item) => item.name.endsWith('.java')
    ? { ...item, content: `${item.content}\nthis is not java\n` } : item);
  const bad = await uploadZip(broken);
  await finished(bad);
  assert.equal((await job(bad)).state, 'FAILED');
  assert.match(await log(bad), /compileDebugJavaWithJavac/);
  passed('a compile error ends FAILED with the reason in the log');

  const doomed = await uploadZip(sample);
  await until('the build to start', () => running(doomed), 120);
  await fetch(`${base}/api/jobs/${doomed}/cancel`, { method: 'POST', headers: auth });
  await finished(doomed);
  assert.equal((await job(doomed)).state, 'CANCELLED');
  assert.equal(containers() + networks(), '', 'cancel left containers or networks behind');
  passed('cancelling a running build removes its containers');

  const interrupted = await uploadZip(sample);
  await until('the build to start', () => running(interrupted), 120);
  worker.kill('SIGKILL');
  worker = start('worker-main.ts');
  assert.equal((await expectApk(interrupted)).attempts, 2);
  await until('cleanup', async () => containers() + networks() === '', 60);
  passed('a build survives its worker being killed');
  console.log('end to end: all checks passed');
} finally {
  for (const child of children) child.kill('SIGTERM');
  await sleep(2000);
  await rm(dataDir, { recursive: true, force: true });
}
process.exit(0);
