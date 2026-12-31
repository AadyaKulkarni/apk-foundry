// Runs one build by driving scripts/build-apk.ps1, so the sandbox rules that
// the attack tests cover exist in exactly one place.
import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import type { Config } from './config.ts';

export interface BuildRequest {
  project: string;
  out: string;
  name: string; // container name, apkf-<job>a<attempt>
  cancelFile: string;
  onLine: (line: string) => void;
}

export interface Runner {
  /** Resolves with the runner's exit code. */
  run(request: BuildRequest): Promise<number>;
  /** Removes whatever an earlier attempt at this job left behind. */
  cleanup(prefix: string): Promise<void>;
}

const exec = promisify(execFile);

export function dockerRunner(config: Config): Runner {
  const windows = process.platform === 'win32';
  return {
    run({ project, out, name, cancelFile, onLine }) {
      // Preflight only lets a folder without Gradle settings through for Expo and Flet,
      // which both compile much more than a plain Android project.
      const gradle = ['settings.gradle', 'settings.gradle.kts'].some((file) => existsSync(join(project, file)));
      const timeoutSeconds = gradle ? config.timeoutSeconds : config.expoTimeoutSeconds;
      const args = ['-NoProfile', '-NonInteractive', ...(windows ? ['-ExecutionPolicy', 'RemoteSigned'] : []),
        '-File', config.runnerScript, '-Project', project, '-Out', out, '-JobName', name,
        '-CancelFile', cancelFile, '-Variant', 'release', '-TimeoutSeconds', String(timeoutSeconds), '-UseRegistries',
        ...(config.runtime ? ['-Runtime', config.runtime] : [])];
      // The runner needs none of the platform's own secrets.
      const { APKF_TOKENS, APKF_COOKIE_SECRET, APKF_MASTER_KEY, APKF_S3_ACCESS_KEY, APKF_S3_SECRET_KEY,
        DATABASE_URL, REDIS_URL, ...env } = process.env;
      // Its own process group, so Ctrl+C on the worker lets the current build finish (not on Windows).
      const child = spawn(windows ? 'powershell.exe' : 'pwsh', args,
        { env, stdio: ['ignore', 'pipe', 'pipe'], detached: !windows });
      for (const stream of [child.stdout, child.stderr]) createInterface({ input: stream }).on('line', onLine);
      // A backstop in case the script itself hangs.
      const backstop = setTimeout(() => child.kill('SIGKILL'), (timeoutSeconds + 300) * 1000);
      return new Promise((resolve, reject) => {
        child.on('error', reject);
        child.on('close', (code) => {
          clearTimeout(backstop);
          resolve(code ?? 2);
        });
      });
    },
    async cleanup(prefix) {
      const filter = ['--filter', `name=${prefix}`];
      const ids = async (args: string[]) => (await exec('docker', args)).stdout.split(/\s+/).filter(Boolean);
      for (const id of await ids(['ps', '-aq', ...filter])) await exec('docker', ['rm', '-f', '-v', id]).catch(() => {});
      for (const id of await ids(['network', 'ls', '-q', ...filter])) await exec('docker', ['network', 'rm', id]).catch(() => {});
    },
  };
}
