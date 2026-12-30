import { execFileSync } from 'node:child_process';
import { dockerApkTool } from './apktool.ts';
import { loadConfig } from './config.ts';
import { startSigner } from './signer.ts';
import { loadMasterKey } from './vault.ts';

const config = loadConfig();
const masterKey = loadMasterKey();
const image = 'apk-foundry/android-builder:m4';
if (!execFileSync('docker', ['images', '-q', image]).toString().trim()) {
  console.error(`missing image ${image}. Build it with:\n` +
    '  .\\scripts\\build-apk.ps1 -Project .\\samples\\hello-java -UseRegistries -AcceptAndroidSdkLicense');
  process.exit(1);
}
const signer = await startSigner(config, dockerApkTool(image, config.runtime), masterKey);
console.log('signer ready');
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => signer.close().then(() => process.exit(0)));
}
