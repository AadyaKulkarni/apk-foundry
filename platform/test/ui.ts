// Drives the web page in a phone-sized browser against a real API and a fake
// build. npm run ui (needs `docker compose up -d` and Chrome).
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { buildApp } from '../src/api.ts';
import { loadConfig } from '../src/config.ts';
import { startSigner } from '../src/signer.ts';
import { startWorker } from '../src/worker.ts';
import { fakeApkTool, fakeRunner } from './fake.ts';
import { testDatabaseUrl } from './testdb.ts';
import { project, zipOf } from './zips.ts';

const token = `ui-${randomUUID()}`;
const dir = await mkdtemp(join(tmpdir(), 'apkf-ui-'));
const config = loadConfig({
  ...process.env, DATABASE_URL: await testDatabaseUrl(), APKF_TOKENS: `ui-${randomUUID()}:${token}`, APKF_DATA_DIR: dir, APKF_QUEUE: `apkf-ui-${randomUUID().slice(0, 8)}`,
});
const app = await buildApp(config);
const base = await app.listen({ host: '127.0.0.1', port: 0 });
const worker = await startWorker(config, fakeRunner);
const signer = await startSigner(config, fakeApkTool, randomBytes(32));
const browser = await chromium.launch(process.env.APKF_CHROME
  ? { executablePath: process.env.APKF_CHROME, args: ['--no-sandbox'] }
  : { channel: 'chrome' });

try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const problems: string[] = [];
  page.on('pageerror', (error) => problems.push(error.message));
  page.on('console', (message) => {
    // The first visit is signed out, so one 401 is expected.
    if (message.type() === 'error' && !message.text().includes('401')) problems.push(`${message.text()} ${message.location().url}`);
  });
  const shot = async (name: string) => {
    if (process.env.APKF_SHOTS) await page.screenshot({ path: join(process.env.APKF_SHOTS, `${name}.png`), fullPage: true });
  };

  await page.goto(base);
  await page.getByLabel('Invite token').fill('wrong-token-000000000');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('alert').getByText('not valid').waitFor();
  await page.getByLabel('Invite token').fill(token);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByRole('heading', { name: 'New build' }).waitFor();

  await page.getByRole('button', { name: 'Build APK' }).click();
  await page.getByRole('alert').getByText('choose a zip').waitFor();

  const zip = join(dir, 'demo.zip');
  await writeFile(zip, await zipOf(project('slow')));
  await page.getByLabel('Zip of your project').setInputFiles(zip);
  await page.getByRole('button', { name: 'Build APK' }).click();
  await page.locator('#log').getByText('step 5').waitFor();
  // The list must follow the build, not stay on the state it had when submitted.
  await page.locator('#jobs').getByText('BUILDING').waitFor();
  await shot('building');
  await page.locator('#state').getByText('COMPLETED').waitFor({ timeout: 30_000 });
  const link = page.getByRole('link', { name: /Download app-release\.apk/ });
  await link.waitFor();
  await page.locator('#downloads').getByText('com.example.demo').waitFor();
  await page.locator('#jobs').getByText('COMPLETED').waitFor();
  await shot('completed');
  const [download] = await Promise.all([page.waitForEvent('download'), link.click()]);
  assert.equal(download.suggestedFilename(), 'app-release.apk');

  const lines = (await page.locator('#log').textContent())!.split('\n').filter((l) => l.startsWith('step '));
  assert.equal(lines.length, 100, 'log lines were lost or repeated');
  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  assert.ok(width <= 390, `page scrolls sideways (${width}px)`);

  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByLabel('Invite token').waitFor();
  assert.deepEqual(problems, []);
  console.log('web page: all checks passed');
} finally {
  await browser.close();
  await worker.close();
  await signer.close();
  await app.close();
  await rm(dir, { recursive: true, force: true });
}
