// Cheap checks that reject an unbuildable upload before it takes a queue slot.
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { safeSegments, UploadError } from './unzip.ts';

export const INSTALLED_SDKS = [36, 37];
export const EXPO_SDK = 58;

const exists = (path: string) => stat(path).then(() => true, () => false);
const hasSettings = async (dir: string) =>
  (await exists(join(dir, 'settings.gradle'))) || (await exists(join(dir, 'settings.gradle.kts')));

/** Finds the folder to build. GitHub and many zips wrap everything in one folder. */
export async function findProjectRoot(dir: string, subPath?: string): Promise<string> {
  let root = dir;
  if (!(await hasSettings(root))) {
    const items = (await readdir(root, { withFileTypes: true })).filter((i) => i.name !== '__MACOSX');
    if (items.length === 1 && items[0].isDirectory()) root = join(root, items[0].name);
  }
  if (subPath) root = join(root, ...safeSegments(subPath));
  if (!(await exists(root))) throw new UploadError('that folder is not in the project');
  // docker --mount would read a comma as the start of another option.
  if (relative(dir, root).includes(',')) throw new UploadError('the project folder name must not contain a comma');
  return root;
}

async function gradleFiles(dir: string, depth = 0, found: string[] = []): Promise<string[]> {
  if (depth > 4 || found.length >= 200) return found;
  for (const item of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, item.name);
    if (item.isDirectory() && !['build', 'node_modules', '.git', '.gradle'].includes(item.name)) {
      await gradleFiles(path, depth + 1, found);
    } else if (item.isFile() && /(\.gradle|\.gradle\.kts|\.versions\.toml)$/.test(item.name)) {
      if ((await stat(path)).size <= 256 * 1024) found.push(path);
    }
  }
  return found;
}

async function unsupportedKind(root: string): Promise<string> {
  const read = (name: string) => readFile(join(root, name), 'utf8').catch(() => '');
  if (/"react-native"\s*:/.test(await read('package.json'))) {
    return 'React Native without Expo is not supported yet';
  }
  if (/\bflet\b/.test((await read('requirements.txt')) + (await read('pyproject.toml')))) {
    return 'Flet projects are not supported yet (planned for Milestone 5)';
  }
  const folders = (await readdir(root, { withFileTypes: true })).filter((i) => i.isDirectory());
  for (const folder of ['', ...folders.map((f) => f.name)]) {
    if (await exists(join(root, folder, 'package.json'))) {
      return 'this looks like a web or Node.js project. apk-foundry builds Android projects and does not wrap websites into apps';
    }
  }
  return 'no settings.gradle or settings.gradle.kts found, so this is not a Gradle project';
}

interface PackageJson { dependencies?: Record<string, unknown> }

/** Reads a small JSON file, or nothing if it is missing or not JSON. */
async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    if ((await stat(path)).size > 256 * 1024) return undefined;
    return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, '')) ?? undefined;
  } catch {
    return undefined;
  }
}

async function preflightExpo(root: string, version: string): Promise<void> {
  const major = Number(/^[~^]?(\d+)(?:\.|$)/.exec(version)?.[1]);
  if (major !== EXPO_SDK) {
    throw new UploadError(`this server builds Expo SDK ${EXPO_SDK} projects, and this one asks for expo ${version.slice(0, 30)}`);
  }
  const has = (name: string) => exists(join(root, name));
  const otherLock = ['yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb'];
  if (!(await has('package-lock.json')) && !(await has('npm-shrinkwrap.json'))
    && (await Promise.all(otherLock.map(has))).includes(true)) {
    throw new UploadError('only npm is supported: add a package-lock.json (run npm install)');
  }
  // With a committed android folder, or settings computed in code, there is nothing more to check.
  if ((await hasSettings(join(root, 'android'))) || (await has('app.config.js')) || (await has('app.config.ts'))) return;
  type App = { android?: { package?: unknown } };
  const app = await readJson<App & { expo?: App }>(join(root, 'app.json'))
    ?? await readJson<App & { expo?: App }>(join(root, 'app.config.json'));
  if (typeof (app?.expo ?? app)?.android?.package !== 'string') {
    throw new UploadError('set expo.android.package in app.json, for example "com.yourname.app"');
  }
}

export async function preflight(root: string): Promise<void> {
  if (!(await hasSettings(root))) {
    const expo = (await readJson<PackageJson>(join(root, 'package.json')))?.dependencies?.expo;
    if (typeof expo === 'string') return preflightExpo(root, expo);
    throw new UploadError(await unsupportedKind(root));
  }
  let application = false;
  for (const file of await gradleFiles(root)) {
    const text = (await readFile(file, 'utf8')).replace(/^\s*\/\/.*$/gm, '');
    application ||= text.includes('com.android.application');
    for (const match of text.matchAll(/\bcompileSdk(?:Version)?\s*(?:=|\(|\s)\s*(\d+)/g)) {
      const sdk = Number(match[1]);
      if (!INSTALLED_SDKS.includes(sdk)) {
        throw new UploadError(`compileSdk ${sdk} is not installed here (available: ${INSTALLED_SDKS.join(', ')})`);
      }
    }
  }
  if (!application) throw new UploadError('no Android application module found (com.android.application)');
}
