import { buildApp } from './api.ts';
import { loadConfig } from './config.ts';

const config = loadConfig();
if (config.tokens.size === 0) throw new Error('set APKF_TOKENS (see .env.example)');
const loopback = ['127.0.0.1', '::1', 'localhost'].includes(config.host);
if (!loopback && config.runtime !== 'runsc' && !config.allowUnsandboxed) {
  throw new Error('refusing to listen on the network without gVisor. Set APKF_RUNTIME=runsc, ' +
    'or APKF_ALLOW_UNSANDBOXED=1 if only people you trust can reach this machine.');
}

const app = await buildApp(config);
await app.listen({ host: config.host, port: config.port });
console.log(`apk-foundry on http://${loopback ? 'localhost' : config.host}:${config.port}`);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => app.close().then(() => process.exit(0)));
}
