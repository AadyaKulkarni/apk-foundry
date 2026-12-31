// The whole platform with real Docker: npm run e2e (needs `docker compose up -d`
// and both build images). E2E_REF picks the commit used for the GitHub case.
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { testDatabaseUrl } from './testdb.ts';
import { zipOf, type Item } from './zips.ts';

const platform = fileURLToPath(new URL('../', import.meta.url));
const token = `e2e-${randomUUID()}`;
const port = 18080;
const dataDir = await mkdtemp(join(tmpdir(), 'apkf-e2e-'));
const env = {
  ...process.env,
  APKF_TOKENS: `e2e-${randomUUID()}:${token}`,
  DATABASE_URL: await testDatabaseUrl(),
  APKF_PORT: String(port),
  APKF_QUEUE: `apkf-e2e-${randomUUID().slice(0, 8)}`,
  APKF_DATA_DIR: dataDir,
};
// Only the signer is given the master key.
const masterKey = randomBytes(32).toString('hex');
const base = `http://127.0.0.1:${port}`;
const auth = { Authorization: `Bearer ${token}` };

const children: ChildProcess[] = [];
function start(script: string, extra: Record<string, string> = {}): ChildProcess {
  const child = spawn(process.execPath, ['--import', 'tsx', `src/${script}`],
    { cwd: platform, env: { ...env, ...extra }, stdio: 'inherit' });
  children.push(child);
  return child;
}

const get = async (path: string) => {
  const response = await fetch(base + path, { headers: auth });
  assert.equal(response.status, 200, path);
  return response;
};
interface Job {
  id: string; state: string; attempts: number; error: string | null;
  artifacts: { name: string; sha256: string; certSha256: string; package: string; debuggable: boolean }[];
}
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
    if (['build', '.gradle', 'node_modules', 'android', '.expo'].includes(entry.name)) continue;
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
  ['COMPLETED', 'FAILED', 'CANCELLED', 'TIMED_OUT'].includes((await job(id)).state), 2700);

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
    assert.equal(artifact.debuggable, false);
    // Checked again here, separately from the signer.
    const file = join(dataDir, 'downloaded.apk');
    await writeFile(file, bytes, { mode: 0o644 });
    const report = execFileSync('docker', ['run', '--rm', '--network', 'none', '-v', `${file}:/downloaded.apk:ro`,
      '--entrypoint', '/opt/android-sdk/build-tools/36.0.0/apksigner', 'apk-foundry/android-builder:m5',
      'verify', '--print-certs', '/downloaded.apk']).toString();
    assert.ok(report.includes(artifact.certSha256), report);
    if (process.env.E2E_KEEP) {
      await mkdir(process.env.E2E_KEEP, { recursive: true });
      await writeFile(join(process.env.E2E_KEEP, `${artifact.package}.apk`), bytes);
    }
  }
  return result;
}

function passed(what: string) {
  console.log(`PASS  ${what}`);
}

try {
  start('api-main.ts');
  start('signer-main.ts', { APKF_MASTER_KEY: masterKey });
  let worker = start('worker-main.ts');
  await until('the API', async () => (await fetch(`${base}/healthz`).catch(() => undefined))?.ok === true, 60);
  if (process.env.E2E_ONLY === 'expo') {
    const app = await uploadZip(await files(join(platform, '../samples/hello-expo'), 'hello-expo/'));
    const built = await expectApk(app);
    assert.equal(built.artifacts[0].package, 'dev.apkfoundry.helloexpo');
    for (const line of (await log(app)).split('\n').filter((l) => /peak memory|BUILD SUCCESSFUL|OK in /.test(l))) {
      console.log(line);
    }
    passed('an Expo project is prebuilt, compiled and signed');
  } else if (process.env.E2E_ONLY === 'flet') {
    const app = await uploadZip(await files(join(platform, '../samples/hello-flet'), 'hello-flet/'));
    const built = await expectApk(app);
    assert.equal(built.artifacts[0].package, 'dev.apkfoundry.hello_flet');
    for (const line of (await log(app)).split('\n').filter((l) => /peak memory|OK in /.test(l))) console.log(line);
    passed('a Flet project is compiled and signed');
  } else {
    const sample = await files(join(platform, '../samples/hello-java'), 'hello-java/');

    // Prints everything a build script can see in its environment.
    const nosy = sample.map((item) => item.name.endsWith('settings.gradle.kts')
      ? { ...item, content: `${item.content}\nprintln(System.getenv().toString())\n` } : item);
    const first = await uploadZip(nosy);
    const stream = await (await get(`/api/jobs/${first}/events`)).text();
    assert.match(stream, /BUILD SUCCESSFUL/);
    assert.match(stream, /data: COMPLETED/);
    assert.ok(!stream.includes(dataDir), 'the log shows a server path');
    const original = (await expectApk(first)).artifacts[0];
    assert.equal(original.package, 'dev.apkfoundry.hellojava');
    assert.match(await log(first), /GRADLE_RO_DEP_CACHE/);
    assert.ok(!(await log(first)).includes(masterKey), 'the build could see the master key');
    passed('zip upload builds, streams its log and returns a signed release APK');

    const kotlin = await expectApk(await submit({
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        repo: 'https://github.com/AadyaKulkarni/apk-foundry',
        ref: process.env.E2E_REF || 'main',
        path: 'samples/hello-kotlin',
      }),
    }));
    assert.notEqual(kotlin.artifacts[0].certSha256, original.certSha256);
    passed('GitHub repository builds and gets its own key');

    const broken = sample.map((item) => item.name.endsWith('.java')
      ? { ...item, content: `${item.content}\nthis is not java\n` } : item);
    const bad = await uploadZip(broken);
    await finished(bad);
    assert.equal((await job(bad)).state, 'FAILED');
    assert.match(await log(bad), /compileReleaseJavaWithJavac/);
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
    const recovered = await expectApk(interrupted);
    assert.equal(recovered.attempts, 2);
    assert.equal(recovered.artifacts[0].certSha256, original.certSha256, 'an update would not install');
    await until('cleanup', async () => containers() + networks() === '', 60);
    passed('a build survives its worker being killed, and a rebuild is signed with the same key');
  }
  console.log('end to end: all checks passed');
} finally {
  for (const child of children) child.kill('SIGTERM');
  await sleep(2000);
  await rm(dataDir, { recursive: true, force: true });
}
process.exit(0);
