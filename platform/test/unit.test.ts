import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { BadApk, parseBadging, parseFingerprint } from '../src/apktool.ts';
import { loadConfig, parseTokens } from '../src/config.ts';
import { archiveUrl } from '../src/github.ts';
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
