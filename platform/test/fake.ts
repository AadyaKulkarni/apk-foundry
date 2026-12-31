// Stands in for Docker: the project's behaviour.txt says how the "build" goes.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { BadApk, type ApkTool, type Keystore } from '../src/apktool.ts';
import type { Runner } from '../src/runner.ts';

export const DEFAULT_PACKAGE = 'com.example.demo';
export const UNSIGNED = 'app-release-unsigned.apk';

export const fakeRunner: Runner = {
  async cleanup() {},
  async run({ project, out, name, cancelFile, onLine }) {
    const behaviour = (await readFile(join(project, 'behaviour.txt'), 'utf8')).trim();
    const attempt = Number(name.slice(name.lastIndexOf('a') + 1));
    onLine(`fake build: ${behaviour}`);
    onLine('project kind: gradle');
    // The real runner leaves the proxy's access log beside the output.
    await writeFile(join(out, 'egress.log'), behaviour === 'downloads'
      ? '1 2 10.0.0.2 TCP_TUNNEL/200 4096 CONNECT repo.maven.apache.org:443 - HIER_DIRECT/1.2.3.4 -\n'
        + '1 2 10.0.0.2 TCP_DENIED/403 0 CONNECT evil.test:443 - HIER_NONE/- text/html\n'
      : '');
    if (behaviour === 'compile-error') {
      onLine('> Task :app:compileReleaseJavaWithJavac FAILED');
      onLine('/work/project/app/src/main/java/com/example/Main.java:12: error: cannot find symbol');
      onLine('FAILED after 9s (exit code 65). See /out/build.log');
      return 65;
    }
    if (behaviour === 'fail') return 65;
    if (behaviour === 'timeout') return 124;
    if (behaviour === 'broken' || (behaviour === 'flaky' && attempt === 1)) return 2;
    if (behaviour === 'secret') onLine('password=hunter2hunter2 ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    if (behaviour === 'hang-first' && attempt === 1) await sleep(600_000);
    if (behaviour === 'slow') {
      for (let i = 0; i < 100; i++) {
        if (existsSync(cancelFile)) return 130;
        onLine(`step ${i}`);
        await sleep(100);
      }
    }
    // "pkg:some.name" builds an app with that package name.
    const apk = Buffer.from(behaviour === 'bad-apk' ? 'garbage'
      : `apk:${behaviour.startsWith('pkg:') ? behaviour.slice(4) : DEFAULT_PACKAGE}`);
    await writeFile(join(out, UNSIGNED), apk);
    await writeFile(join(out, 'SHA256SUMS'), `${createHash('sha256').update(apk).digest('hex')}  ${UNSIGNED}\n`);
    onLine('BUILD SUCCESSFUL');
    onLine('peak memory: 1234 MiB');
    onLine('OK in 7s.');
    return 0;
  },
};

const fingerprintOf = (keystore: Keystore) => {
  // Fails like the real tool if the vault returned the wrong password.
  if (!keystore.data.toString().endsWith(` ${keystore.password}`)) throw new Error('wrong keystore password');
  return createHash('sha256').update(keystore.data).digest('hex');
};

const attempts = new Map<string, number>();

export const fakeApkTool: ApkTool = {
  async prepare(apk, aligned) {
    const text = await readFile(apk, 'utf8');
    if (!text.startsWith('apk:')) throw new BadApk('not an APK');
    const name = text.slice(4);
    const count = (attempts.get(name) ?? 0) + 1;
    attempts.set(name, count);
    if (name === 'com.sign.broken' || (name === 'com.sign.flaky' && count === 1)) throw new Error('docker is unwell');
    await copyFile(apk, aligned);
    return { package: name, versionCode: '1', versionName: '1.0', minSdk: '24', targetSdk: '37', permissions: [], debuggable: false };
  },
  async createKey(packageName, _alias, password) {
    return Buffer.from(`fake key for ${packageName} ${randomBytes(8).toString('hex')} ${password}`);
  },
  async fingerprint(keystore) {
    return fingerprintOf(keystore);
  },
  async sign(keystore, apk, signed) {
    const certificate = fingerprintOf(keystore);
    await writeFile(signed, `${await readFile(apk, 'utf8')}\nsigned with ${certificate}`);
    return certificate;
  },
};
