// A worker in its own process, so a test can kill it in the middle of a build.
import { loadConfig } from '../src/config.ts';
import { startWorker } from '../src/worker.ts';
import { fakeRunner } from './fake.ts';

const config = { ...loadConfig(), lockDurationMs: 2000, reconcileMs: 1000 };
await startWorker(config, fakeRunner);
console.log('ready');
