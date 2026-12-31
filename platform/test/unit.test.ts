import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { BadApk, parseBadging, parseFingerprint } from '../src/apktool.ts';
import { loadConfig, parseTokens } from '../src/config.ts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { explain, explainFromRules } from '../src/explain.ts';
import { archiveUrl } from '../src/github.ts';
import { parseBuildLog, parseEgress, prometheus } from '../src/metrics.ts';
import { findProjectRoot, preflight } from '../src/preflight.ts';
import { scrubber } from '../src/scrub.ts';
import { createStorage } from '../src/storage.ts';
import { loadMasterKey, seal, unseal } from '../src/vault.ts';
import { extractZip, LIMITS, safeSegments } from '../src/unzip.ts';
import { outcome } from '../src/worker.ts';
import { project, rename, zipOf, type Item } from './zips.ts';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'apkf-unit-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function extract(zip: Buffer, limits = LIMITS) {
  await writeFile(join(dir, 'in.zip'), zip);
  await extractZip(join(dir, 'in.zip'), join(dir, 'out'), limits);
  return join(dir, 'out');
}

describe('zip extraction', () => {
  it('extracts an ordinary project', async () => {
    const out = await extract(await zipOf(project('ok')));
    expect(await readFile(join(out, 'demo/behaviour.txt'), 'utf8')).toBe('ok');
  });

  it('reads the backslash names that Windows PowerShell writes', async () => {
    const zip = rename(await zipOf([{ name: 'demo/file.txt', content: 'x' }]), 'demo/file.txt', 'demo\\file.txt');
    expect(await readFile(join(await extract(zip), 'demo/file.txt'), 'utf8')).toBe('x');
  });

  it.each([
    ['../escape.txt', 'aa/escape.txt'],
    ['a/../../e.txt', 'a/bb/cc/e.txt'],
    ['/etc/evil.txt', 'xetc/evil.txt'],
    ['..\\escape.txt', 'aaaescape.txt'],
    ['C:/escape.txt', 'CC/escape.txt'],
  ])('rejects the path %s', async (bad, placeholder) => {
    const zip = rename(await zipOf([{ name: placeholder, content: 'x' }]), placeholder, bad);
    await expect(extract(zip)).rejects.toThrow();
    expect(await readdir(dir)).not.toContain('escape.txt');
  });

  it.each(['a//b', 'a/./b', 'nul', 'COM1.txt', 'trailing.', 'what?', 'x/'.repeat(41)])('rejects the name %j', (name) => {
    expect(() => safeSegments(name)).toThrow();
  });

  it('rejects symbolic links', async () => {
    await expect(extract(await zipOf([{ name: 'link', content: '/etc/passwd', mode: 0o120777 }])))
      .rejects.toThrow('links');
  });

  it('stops an archive that expands too much', async () => {
    const bomb = await zipOf([{ name: 'a', content: Buffer.alloc(600_000) }, { name: 'b', content: Buffer.alloc(600_000) }]);
    expect(bomb.length).toBeLessThan(5_000);
    await expect(extract(bomb, { ...LIMITS, totalBytes: 1_000_000 })).rejects.toThrow('too much data');
  });

  it('limits the number and size of files', async () => {
    const two: Item[] = [{ name: 'a', content: '12345' }, { name: 'b' }];
    await expect(extract(await zipOf(two), { ...LIMITS, entries: 1 })).rejects.toThrow('too many');
    await expect(extract(await zipOf(two), { ...LIMITS, fileBytes: 4 })).rejects.toThrow('too large');
  });

  it('rejects conflicting and non-zip input', async () => {
    await expect(extract(await zipOf([{ name: 'a', content: 'x' }, { name: 'a/b', content: 'y' }]))).rejects.toThrow('conflicting');
    await expect(extract(Buffer.from('hello'))).rejects.toThrow('not a readable zip');
  });
});

describe('pre-flight check', () => {
  const check = async (items: Item[], subPath?: string) =>
    preflight(await findProjectRoot(await extract(await zipOf(items)), subPath));

  it('accepts an Android project inside one top folder', async () => {
    await expect(check(project('ok'))).resolves.toBeUndefined();
  });

  it('accepts a chosen folder', async () => {
    const items = project('ok').map((i) => ({ ...i, name: `repo/samples/${i.name}` }));
    await expect(check([...items, { name: 'repo/README.md' }], 'samples/demo')).resolves.toBeUndefined();
  });

  const appJson = '{"expo":{"android":{"package":"com.example.app"}}}';
  const expo = (...rest: Item[]): Item[] =>
    [{ name: 'package.json', content: '{"dependencies":{"expo":"~58.1.5"}}' }, ...rest];

  it.each([
    ['app.json', expo({ name: 'app.json', content: `\uFEFF${appJson}` }, { name: 'package-lock.json' })],
    ['a config written in code', expo({ name: 'app.config.ts' })],
    ['a committed android folder', expo({ name: 'android/settings.gradle' })],
  ])('accepts an Expo project with %s', async (_name, items) => {
    await expect(check(items)).resolves.toBeUndefined();
  });

  const flet = (python: string): Item[] => [
    { name: 'pyproject.toml', content: `[project]\nrequires-python = "${python}"\ndependencies = ["flet==1.2.2"]` },
    { name: 'src/main.py' },
  ];

  it.each(['>=3.12', '>=3.10,<4', '~=3.12', '==3.14.*', '<=3.14'])('accepts a Flet project for Python %s', async (python) => {
    await expect(check(flet(python))).resolves.toBeUndefined();
  });

  it.each(['==1.2.2', '==1.2.*', '==1.*', '~=1.0', '>=0.28', '>=1.0,<2', '<=1.2'])('accepts flet%s', async (specifier) => {
    await expect(check([{ name: 'requirements.txt', content: `flet${specifier}` }, { name: 'main.py' }])).resolves.toBeUndefined();
  });

  it.each([
    ['requirements.txt', 'requests\nflet\n'],
    ['pyproject.toml', '[tool.flet.app]\npath = "app"\n\n[project]\ndependencies = ["flet>=1.0"]'],
  ])('accepts a Flet project described by %s', async (name, content) => {
    await expect(check([{ name, content }, { name: 'main.py' }])).resolves.toBeUndefined();
  });

  it.each([
    ['not-Gradle', [{ name: 'notes.txt' }], 'not a Gradle project'],
    ['web app', [{ name: 'web/package.json', content: '{"devDependencies":{"vite":"1"}}' }, { name: 'ml/train.py' }], 'does not wrap websites'],
    ['bare React Native', [{ name: 'package.json', content: '{"dependencies":{"react-native":"0.88.2"}}' }], 'without Expo'],
    ['old Expo', [{ name: 'package.json', content: '{"dependencies":{"expo":"~52.0.0"}}' }], 'Expo SDK 58'],
    ['Expo without a package name', expo({ name: 'app.json', content: '{"expo":{"name":"x"}}' }), 'expo.android.package'],
    ['Expo with a yarn lock', expo({ name: 'app.json', content: appJson }, { name: 'yarn.lock' }), 'only npm'],
    ['old Flet', [{ name: 'requirements.txt', content: 'flet==0.28.3' }, { name: 'main.py' }], 'Flet 1.2'],
    ['Flet below 1.0', [{ name: 'pyproject.toml', content: 'dependencies = ["flet[all]<1"]' }, { name: 'main.py' }], 'Flet 1.2'],
    ['Flet capped below 1.2', [{ name: 'requirements.txt', content: 'flet>=1.0,<1.2' }, { name: 'main.py' }], 'Flet 1.2'],
    ['Flet on an old Python', flet('==3.12.*'), 'Python 3.14'],
    ['Flet capped below 3.14', flet('>=3.10,<3.14'), 'Python 3.14'],
    ['Flet without an entry point', [{ name: 'requirements.txt', content: 'flet' }], 'main.py'],
    ['other Python', [{ name: 'requirements.txt', content: 'flet-like==1\nflask' }], 'not a Gradle project'],
    ['library-only', [{ name: 'settings.gradle' }, { name: 'build.gradle', content: "plugins { id 'java' }" }], 'no Android application'],
    ['old SDK', [{ name: 'settings.gradle' }, { name: 'build.gradle', content: "plugins { id 'com.android.application' }\nandroid { compileSdkVersion 30 }" }], 'compileSdk 30'],
    ['comma folder', [{ name: 'a,b/settings.gradle' }], 'comma'],
  ])('rejects a %s upload', async (_name, items, message) => {
    await expect(check(items)).rejects.toThrow(message);
  });
});

describe('GitHub addresses', () => {
  it('builds a codeload address', () => {
    expect(archiveUrl('https://github.com/a/b.git', 'v1.0')).toBe('https://codeload.github.com/a/b/zip/v1.0');
  });

  it.each(['http://github.com/a/b', 'https://github.com.evil.test/a/b', 'https://user@github.com/a/b',
    'https://github.com/a/b/../c', 'https://github.com/a/..', 'file:///etc/passwd', 'https://169.254.169.254/a/b',
  ])('rejects %s', (url) => {
    expect(() => archiveUrl(url)).toThrow();
  });

  it.each(['../x', 'a/../../b', '-x', 'a b', 'a?x=1'])('rejects the ref %s', (ref) => {
    expect(() => archiveUrl('https://github.com/a/b', ref)).toThrow();
  });
});

describe('small rules', () => {
  it('removes secrets from log lines, including multi-line keys', () => {
    const clean = scrubber();
    const out = [
      'password = "s3cretvalue"', 'AKIAABCDEFGHIJKLMNOP', 'https://me:pw123@example.com/x',
      'Authorization: Bearer abc.def', '-----BEGIN RSA PRIVATE KEY-----', 'MIIEsecretbody',
      '-----END RSA PRIVATE KEY-----', '> Task :app:compileDebugJavaWithJavac',
    ].map(clean).join('\n');
    for (const secret of ['s3cretvalue', 'AKIAABCDEFGHIJKLMNOP', 'pw123', 'abc.def', 'MIIEsecretbody']) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain('> Task :app:compileDebugJavaWithJavac');
  });

  it('maps runner exit codes', () => {
    expect([0, 64, 65, 70, 124, 130, 137].map((c) => (outcome(c) as { state: string }).state))
      .toEqual(['COMPLETED', 'FAILED', 'FAILED', 'FAILED', 'TIMED_OUT', 'CANCELLED', 'FAILED']);
    expect(outcome(2)).toBe('retry');
  });

  it('refuses weak or example tokens', () => {
    expect(() => parseTokens('me:short')).toThrow();
    expect(() => parseTokens('me:change-this-to-a-long-random-string')).toThrow();
    expect(parseTokens('me:0123456789abcdef').get('0123456789abcdef')).toBe('me');
  });
});

describe('signing helpers', () => {
  it('seals keys so that only the same master key and row can open them', () => {
    const master = randomBytes(32);
    const sealed = seal(master, Buffer.from('secret'), 'alice/app');
    expect(sealed.toString('latin1')).not.toContain('secret');
    expect(unseal(master, sealed, 'alice/app').toString()).toBe('secret');
    expect(() => unseal(randomBytes(32), sealed, 'alice/app')).toThrow();
    expect(() => unseal(master, sealed, 'bob/app')).toThrow();
    sealed[sealed.length - 1] ^= 1;
    expect(() => unseal(master, sealed, 'alice/app')).toThrow();
  });

  it('refuses a missing or short master key', () => {
    expect(() => loadMasterKey({})).toThrow('npm run keys -- init');
    expect(() => loadMasterKey({ APKF_MASTER_KEY: 'abcd' })).toThrow();
  });

  it('reads the manifest report of an APK', () => {
    const report = [
      "package: name='dev.example.app' versionCode='7' versionName='1.2' platformBuildVersionName='16'",
      "minSdkVersion:'24'", "targetSdkVersion:'37'", "uses-permission: name='android.permission.INTERNET'",
    ].join('\n');
    expect(parseBadging(report)).toEqual({
      package: 'dev.example.app', versionCode: '7', versionName: '1.2', minSdk: '24', targetSdk: '37',
      permissions: ['android.permission.INTERNET'], debuggable: false,
    });
    expect(parseBadging(`${report}\napplication-debuggable`).debuggable).toBe(true);
    for (const name of ['', 'nodots', 'a.b c', '../x.y']) {
      expect(() => parseBadging(`package: name='${name}' versionCode='1'`)).toThrow(BadApk);
    }
  });

  it('reads certificate fingerprints from both tools', () => {
    const hex = 'ab'.repeat(32);
    const pairs = hex.match(/../g)!.join(':').toUpperCase();
    expect(parseFingerprint(`Signer #1 certificate SHA-256 digest: ${hex}`)).toBe(hex);
    expect(parseFingerprint(`Certificate fingerprints:\n\t SHA1: AA:BB\n\t SHA256: ${pairs}\n`)).toBe(hex);
    expect(() => parseFingerprint('nothing')).toThrow();
  });

  it('keeps local artifacts inside their folder', async () => {
    const storage = createStorage(loadConfig({ APKF_DATA_DIR: dir }));
    await writeFile(join(dir, 'a.apk'), 'x');
    await expect(storage.put('signed/../../escape', join(dir, 'a.apk'))).rejects.toThrow('unsafe path');
    await storage.put('signed/job/a.apk', join(dir, 'a.apk'));
    expect((await storage.open('signed/job/a.apk'))!.size).toBe(1);
    await storage.remove('signed/job');
    expect(await storage.open('signed/job/a.apk')).toBeUndefined();
  });
});

describe('build metrics', () => {
  const log = ['fake build', 'project kind: flet', 'peak memory: 9709 MiB', 'OK in 273s. APK in /out'];

  it('reads what the build reported about itself', () => {
    expect(parseBuildLog(log)).toEqual({ kind: 'flet', peakMemoryMiB: 9709, buildSeconds: 273 });
  });

  it('ignores lines a build could forge from its own output', () => {
    expect(parseBuildLog(['x project kind: gradle', 'peak memory: lots MiB', 'OK in -5s.'])).toEqual({});
  });

  it('counts allowed and refused requests from the proxy log', () => {
    const egress = [
      '1766 102 172.18.0.3 TCP_TUNNEL/200 51234 CONNECT repo.maven.apache.org:443 - HIER_DIRECT/1.1.1.1 -',
      '1767 1 172.18.0.3 TCP_DENIED/403 3879 CONNECT pub.dev:443 - HIER_NONE/- text/html',
      '1768 50 172.18.0.3 TCP_TUNNEL/200 1024 CONNECT dl.google.com:443 - HIER_DIRECT/2.2.2.2 -',
      '1769 0 172.18.0.3 NONE_NONE/000 0 CONNECT error:transaction-end-before-headers - HIER_NONE/- -',
      'rubbish',
    ].join('\n');
    expect(parseEgress(egress)).toEqual({
      registryRequests: 2,
      registryBytes: 52258,
      deniedRequests: 1,
      hosts: ['dl.google.com', 'repo.maven.apache.org'],
    });
  });

  it('writes the Prometheus format with escaped labels', () => {
    const zero = { p50: 0, p95: 0, max: 0 };
    const text = prometheus({
      windowHours: 168,
      jobs: { total: 2, byState: { COMPLETED: 1, FAILED: 1 } },
      queueWait: { p50: 2, p95: 9, max: 9 },
      endToEnd: zero,
      byKind: [{ kind: 'gradle', builds: 2, buildSeconds: { p50: 60, p95: 90, max: 90 }, peakMemoryMiB: 1200 }],
      cache: { gradleBuilds: 2, servedFromCache: 1, hitRate: 0.5 },
      failures: [{ reason: 'a "quoted" reason', count: 1 }],
      egress: { registryRequests: 7, deniedRequests: 1, registryMiB: 3 },
    });
    expect(text).toContain('apkf_jobs_total{state="COMPLETED"} 1');
    expect(text).toContain('apkf_queue_wait_seconds{quantile="0.95"} 9');
    expect(text).toContain('apkf_build_seconds{kind="gradle",quantile="0.5"} 60');
    expect(text).toContain('apkf_dependency_cache_hit_ratio 0.5');
    expect(text).toContain('apkf_failures_total{reason="a \\"quoted\\" reason"} 1');
    expect(text.endsWith('\n')).toBe(true);
  });
});

describe('explaining a failure', () => {
  const rules = (log: string, code: number | null = 65) => explainFromRules(log, code)?.summary ?? '';

  it.each([
    ['CONNECT refused by proxy: HTTP/1.1 403 Forbidden', 'does not allow'],
    ['> Could not find com.example:widget:1.2.3.', 'com.example:widget:1.2.3'],
    ['java.lang.OutOfMemoryError: Java heap space', 'out of memory'],
    ['AAPT: error: resource string/missing not found.', 'resource string/missing not found'],
    ['/src/Main.java:12: error: cannot find symbol', 'Java does not compile: Main.java line 12'],
    ['e: file:///work/App.kt:8:5 unresolved reference', 'Kotlin does not compile: App.kt line 8'],
    ['Unsupported class file major version 68', 'different Java version'],
    ['npm error ERESOLVE could not resolve', 'npm packages failed'],
    ['Error building Flet app - see the log', 'Packaging the Python app failed'],
    ["Execution failed for task ':app:lintVitalRelease'.", ':app:lintVitalRelease'],
  ])('matches %s', (line, expected) => {
    expect(rules(`noise\n${line}\nmore noise`)).toContain(expected);
  });

  it('prefers the specific cause over the Gradle task name', () => {
    const log = "Execution failed for task ':app:compile'.\n> Could not find com.example:widget:1.0";
    expect(rules(log)).toContain('com.example:widget:1.0');
  });

  it('explains the exit code when the log says nothing', () => {
    expect(rules('nothing useful here', 124)).toContain('time limit');
    expect(rules('nothing useful here', 137)).toContain('memory');
    expect(explainFromRules('nothing useful here', 65)).toBeUndefined();
  });

  it('only looks at the end of a long log', () => {
    const filler = Array.from({ length: 400 }, (_, i) => `line ${i}`).join('\n');
    expect(rules(`java.lang.OutOfMemoryError\n${filler}`)).toBe('');
  });

  it('keeps the matched line as evidence', () => {
    expect(explainFromRules('AAPT: error: bad value', 65)?.evidence).toBe('AAPT: error: bad value');
  });
});

describe('asking a model', () => {
  const log = 'FAILURE: Build failed\nsomething unusual happened';
  const serve = async (handler: (request: IncomingMessage, response: ServerResponse) => void) => {
    const server = createServer(handler).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    return {
      config: { ...loadConfig({}), llm: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'test-key', model: 'm' } },
      close: () => new Promise((resolve) => server.close(resolve)),
    };
  };

  it('uses the answer, and sends only the scrubbed log tail', async () => {
    let seen: Record<string, unknown> = {};
    const { config, close } = await serve(async (request, response) => {
      seen = JSON.parse(await new Promise<string>((resolve) => {
        let body = '';
        request.on('data', (chunk) => { body += chunk; });
        request.on('end', () => resolve(body));
      }));
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ choices: [{ message: { content: 'The build ran out of disk space.' } }] }));
    });
    try {
      const answer = await explain(config, `${log}\npassword=hunter2hunter2`, 65);
      expect(answer).toEqual({ summary: 'The build ran out of disk space.', source: 'model' });
      expect(seen.model).toBe('m');
      expect(JSON.stringify(seen)).toContain('something unusual happened');
      expect(JSON.stringify(seen)).not.toContain('hunter2');
    } finally {
      await close();
    }
  });

  it('falls back to the rules when the endpoint fails', async () => {
    const { config, close } = await serve((_request, response) => {
      response.statusCode = 500;
      response.end('nope');
    });
    try {
      const answer = await explain(config, 'java.lang.OutOfMemoryError: Java heap space', 65);
      expect(answer?.source).toBe('rules');
      expect(answer?.summary).toContain('out of memory');
    } finally {
      await close();
    }
  });

  it('is not called at all when no model is configured', async () => {
    const config = { ...loadConfig({}), llm: undefined };
    expect(await explain(config, 'AAPT: error: bad value', 65)).toMatchObject({ source: 'rules' });
  });
});
