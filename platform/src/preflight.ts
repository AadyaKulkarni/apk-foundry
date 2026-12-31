// Cheap checks that reject an unbuildable upload before it takes a queue slot.
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { safeSegments, UploadError } from './unzip.ts';

export const INSTALLED_SDKS = [36, 37];
export const EXPO_SDK = 58;
export const FLET_VERSION = '1.2';
/** The image carries the Android runtime for this Python version only. */
export const FLET_PYTHON = [3, 14] as const;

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
  const folders = (await readdir(root, { withFileTypes: true })).filter((i) => i.isDirectory());
  for (const folder of ['', ...folders.map((f) => f.name)]) {
    if (await exists(join(root, folder, 'package.json'))) {
      return 'this looks like a web or Node.js project. apk-foundry builds Android projects and does not wrap websites into apps';
    }
  }
  return 'no settings.gradle or settings.gradle.kts found, so this is not a Gradle project';
}

interface PackageJson { dependencies?: Record<string, unknown> }

/** A small text file, or nothing if it is missing or too big to be a project file. */
async function readSmall(path: string): Promise<string> {
  try {
    return (await stat(path)).size > 256 * 1024 ? '' : await readFile(path, 'utf8');
  } catch {
    return '';
  }
}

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

// The same test as scripts/build-apk.ps1 and docker/build.sh: a dependency named flet.
const FLET = /(^|["'\s])flet([^a-z0-9_-]|$)/im;

/** Whether the range in requires-python leaves room for the image's Python. */
function allowsPython(range: string): boolean {
  const [major, minor] = FLET_PYTHON;
  return range.split(',').every((clause) => {
    const match = /^\s*(>=|<=|==|~=|<)\s*(\d+)(?:\.(\d+))?(\.\w+|\.\*)?/.exec(clause);
    if (!match) return true;
    const [, operator, first, second = '0', patch] = match;
    const difference = major - Number(first) || minor - Number(second);
    if (operator === '>=') return difference >= 0;
    if (operator === '<=') return difference <= 0;
    if (operator === '<') return difference < 0;
    // ~=3.12 means any later 3.x, while ~=3.12.0 stays on 3.12.
    if (operator === '~=' && patch === undefined) return major === Number(first) && minor >= Number(second);
    return difference === 0;
  });
}

/** Whether a version specifier such as ">=1.0,<2" leaves room for the image's Flet. */
function allowsFlet(specifier: string): boolean {
  const [ourMajor, ourMinor] = FLET_VERSION.split('.').map(Number);
  return specifier.split(',').every((clause) => {
    const match = /^\s*(==|~=|<=|<)\s*(\d+(?:\.\d+)*)(\.\*)?/.exec(clause);
    if (!match) return true;
    const [, operator, version, wildcard] = match;
    const parts = version.split('.').map(Number);
    const [major, minor = 0, patch = 0] = parts;
    const difference = major - ourMajor || minor - ourMinor;
    if (operator === '<=') return difference >= 0;
    if (operator === '<') return difference > 0 || (difference === 0 && patch > 0);
    if (wildcard && parts.length === 1) return major === ourMajor;
    if (operator === '~=' && parts.length === 2) return major === ourMajor && minor <= ourMinor;
    return difference === 0;
  });
}

async function preflightFlet(root: string, dependencies: string, pyproject: string): Promise<void> {
  const wanted = /(?:^|["'\s])flet(?:\[[^\]]*\])?[ \t]*([<>=!~][^"';#\n]{0,100})/im.exec(dependencies)?.[1].trim();
  if (wanted && !allowsFlet(wanted)) {
    throw new UploadError(`this server builds Flet ${FLET_VERSION} projects, and this one asks for flet${wanted.slice(0, 30)}`);
  }
  const range = /^[ \t]*requires-python[ \t]*=[ \t]*["']([^"'\n]{1,100})["']/m.exec(pyproject)?.[1];
  if (range && !allowsPython(range)) {
    throw new UploadError(`this server builds Flet apps with Python ${FLET_PYTHON.join('.')}, which requires-python "${range}" excludes`);
  }
  // Without a setting that says otherwise, flet build starts from main.py.
  const main = (await exists(join(root, 'main.py'))) || (await exists(join(root, 'src', 'main.py')));
  if (!main && !/\bmodule\b|\[tool\.flet\.app\]/.test(pyproject)) {
    throw new UploadError('no main.py found, so flet build has nothing to start from');
  }
}

export async function preflight(root: string): Promise<void> {
  if (!(await hasSettings(root))) {
    const expo = (await readJson<PackageJson>(join(root, 'package.json')))?.dependencies?.expo;
    if (typeof expo === 'string') return preflightExpo(root, expo);
    const read = (name: string) => readSmall(join(root, name));
    const pyproject = await read('pyproject.toml');
    const dependencies = `${await read('requirements.txt')}\n${pyproject}`;
    if (FLET.test(dependencies)) return preflightFlet(root, dependencies, pyproject);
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
