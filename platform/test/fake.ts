// Stands in for Docker: the project's behaviour.txt says how the "build" goes.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Runner } from '../src/runner.ts';

export const APK = Buffer.from('not really an apk');

export const fakeRunner: Runner = {
  async cleanup() {},
  async run({ project, out, name, cancelFile, onLine }) {
    const behaviour = (await readFile(join(project, 'behaviour.txt'), 'utf8')).trim();
    const attempt = Number(name.slice(name.lastIndexOf('a') + 1));
    onLine(`fake build: ${behaviour}`);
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
    await writeFile(join(out, 'app-debug.apk'), APK);
    await writeFile(join(out, 'SHA256SUMS'), `${createHash('sha256').update(APK).digest('hex')}  app-debug.apk\n`);
    onLine('BUILD SUCCESSFUL');
    return 0;
  },
};
