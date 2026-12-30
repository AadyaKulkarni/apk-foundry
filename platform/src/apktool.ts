// Android tools, each run in a throwaway container with no network. The host
// never parses a submitted APK itself.
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import type { ApkInfo } from './db.ts';

/** The APK itself is the problem, so trying again will not help. */
export class BadApk extends Error {}

export interface Keystore { data: Buffer; alias: string; password: string }

export interface ApkTool {
  /** Reads the manifest and aligns the file. No key is present while this runs. */
  prepare(apk: string, aligned: string): Promise<ApkInfo>;
  createKey(packageName: string, alias: string, password: string): Promise<Buffer>;
  /** The SHA-256 fingerprint of the certificate in a keystore. */
  fingerprint(keystore: Keystore): Promise<string>;
  /** Signs, verifies, and returns the certificate fingerprint. */
  sign(keystore: Keystore, apk: string, signed: string): Promise<string>;
}

const PACKAGE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/;

/** Parses `aapt2 dump badging`. */
export function parseBadging(text: string): ApkInfo {
  const first = (pattern: RegExp) => pattern.exec(text)?.[1] ?? '';
  const name = first(/^package: .*?\bname='([^']*)'/m);
  if (!PACKAGE.test(name) || name.length > 200) throw new BadApk('the APK has no usable package name');
  return {
    package: name,
    versionCode: first(/^package: .*?\bversionCode='([^']*)'/m),
    versionName: first(/^package: .*?\bversionName='([^']*)'/m).slice(0, 100),
    minSdk: first(/^(?:sdkVersion|minSdkVersion):'([^']*)'/m),
    targetSdk: first(/^targetSdkVersion:'([^']*)'/m),
    permissions: [...text.matchAll(/^uses-permission: name='([^']{1,200})'/gm)].map((m) => m[1]).slice(0, 200),
    debuggable: /^application-debuggable/m.test(text),
  };
}

export function parseFingerprint(text: string): string {
  // keytool prints colon-separated pairs, apksigner plain hex.
  const match = /(?:SHA-?256(?: digest)?:\s*)((?:[0-9A-Fa-f]{2}:?){32})/.exec(text);
  if (!match) throw new Error('no certificate fingerprint in the tool output');
  return match[1].replaceAll(':', '').toLowerCase();
}

const TOOLS = '/opt/android-sdk/build-tools/36.0.0';
const exec = promisify(execFile);

export function dockerApkTool(image: string, runtime: string): ApkTool {
  interface Box {
    write(path: string, source: Readable): Promise<void>;
    read(path: string, file: string): Promise<void>;
    run(...command: string[]): Promise<string>;
  }

  async function inBox<T>(use: (box: Box) => Promise<T>): Promise<T> {
    const name = `apkf-sign-${randomBytes(8).toString('hex')}`;
    await exec('docker', ['run', '-d', '--rm', '--name', name, '--network', 'none', '--read-only',
      '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--memory', '1g', '--memory-swap', '1g',
      '--cpus', '2', '--pids-limit', '256', '--log-driver', 'none',
      '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m',
      '--tmpfs', '/work:rw,nosuid,nodev,uid=10001,gid=10001,mode=0700,size=768m',
      ...(runtime ? ['--runtime', runtime] : []),
      // The container removes itself if the signer dies.
      '--entrypoint', 'sleep', image, '600']);
    const finished = (child: ReturnType<typeof spawn>) => new Promise<void>((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`docker exec exited ${code}`))));
    });
    try {
      return await use({
        // Files go through stdin and stdout, so secrets never touch the host disk.
        async write(path, source) {
          const child = spawn('docker', ['exec', '-i', name, 'sh', '-c', 'cat > "$1"', 'sh', path],
            { stdio: ['pipe', 'ignore', 'inherit'] });
          await Promise.all([pipeline(source, child.stdin!), finished(child)]);
        },
        async read(path, file) {
          const child = spawn('docker', ['exec', name, 'cat', path], { stdio: ['ignore', 'pipe', 'inherit'] });
          await Promise.all([pipeline(child.stdout!, createWriteStream(file)), finished(child)]);
        },
        async run(...command) {
          try {
            return (await exec('docker', ['exec', name, ...command], { maxBuffer: 4 * 1024 * 1024, timeout: 300_000 })).stdout;
          } catch (error) {
            const { code, stderr } = error as { code?: number; stderr?: string };
            const message = `${command[0].split('/').pop()} failed: ${String(stderr).slice(0, 500)}`;
            // 1 is the tool rejecting its input; anything else is our side.
            throw code === 1 ? new BadApk(message) : new Error(message);
          }
        },
      });
    } finally {
      await exec('docker', ['rm', '-f', name]).catch(() => {});
    }
  }

  const bytes = (data: Buffer | string) => Readable.from([Buffer.from(data)]);

  async function load(box: Box, keystore: Keystore) {
    await box.write('/work/key.p12', bytes(keystore.data));
    await box.write('/work/pass', bytes(`${keystore.password}\n`));
  }

  return {
    prepare: (apk, aligned) => inBox(async (box) => {
      await box.write('/work/in.apk', createReadStream(apk));
      const info = parseBadging(await box.run(`${TOOLS}/aapt2`, 'dump', 'badging', '/work/in.apk'));
      // -P 16: native libraries aligned for 16 KB memory pages.
      await box.run(`${TOOLS}/zipalign`, '-f', '-P', '16', '4', '/work/in.apk', '/work/aligned.apk');
      await box.read('/work/aligned.apk', aligned);
      return info;
    }),

    createKey: (packageName, alias, password) => inBox(async (box) => {
      await box.write('/work/pass', bytes(`${password}\n`));
      await box.run('keytool', '-genkeypair', '-keystore', '/work/key.p12', '-storetype', 'PKCS12',
        '-storepass:file', '/work/pass', '-alias', alias, '-keyalg', 'RSA', '-keysize', '4096',
        '-sigalg', 'SHA256withRSA', '-validity', '10000', '-dname', `CN=${packageName}, O=apk-foundry`);
      return Buffer.from(await box.run('base64', '-w0', '/work/key.p12'), 'base64');
    }),

    fingerprint: (keystore) => inBox(async (box) => {
      await load(box, keystore);
      return parseFingerprint(await box.run('keytool', '-list', '-v', '-keystore', '/work/key.p12',
        '-storepass:file', '/work/pass', '-alias', keystore.alias));
    }),

    sign: (keystore, apk, signed) => inBox(async (box) => {
      await load(box, keystore);
      await box.write('/work/in.apk', createReadStream(apk));
      await box.run(`${TOOLS}/apksigner`, 'sign', '--ks', '/work/key.p12', '--ks-key-alias', keystore.alias,
        '--ks-pass', 'file:/work/pass', '--out', '/work/signed.apk', '/work/in.apk');
      const report = await box.run(`${TOOLS}/apksigner`, 'verify', '--print-certs', '/work/signed.apk');
      await box.read('/work/signed.apk', signed);
      return parseFingerprint(report);
    }),
  };
}
