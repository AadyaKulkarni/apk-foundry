import { execFileSync } from 'node:child_process';
import { loadConfig } from './config.ts';
import { dockerRunner } from './runner.ts';
import { startWorker } from './worker.ts';

const config = loadConfig();
for (const image of ['apk-foundry/android-builder:m5', 'apk-foundry/egress-proxy:m5']) {
  if (!execFileSync('docker', ['images', '-q', image]).toString().trim()) {
    console.error(`missing image ${image}. Build both once with:\n` +
      '  .\\scripts\\build-apk.ps1 -Project .\\samples\\hello-java -UseRegistries -AcceptAndroidSdkLicense');
    process.exit(1);
  }
}
if (!execFileSync('docker', ['images', '-q', 'apk-foundry/expo-builder:m5']).toString().trim()) {
  console.warn('Expo projects cannot be built until you run:\n' +
    '  .\\scripts\\build-apk.ps1 -Project .\\samples\\hello-expo -UseRegistries -AcceptAndroidSdkLicense');
}
if (config.runtime !== 'runsc') console.warn('warning: no gVisor. Only build code you trust.');

const worker = await startWorker(config, dockerRunner(config));
console.log('worker ready');
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    console.log('stopping; waiting for the current build');
    worker.close().then(() => process.exit(0));
  });
}
