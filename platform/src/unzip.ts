// Extraction of an untrusted archive: no traversal, links, or zip bombs.
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import yauzl from 'yauzl';

export class UploadError extends Error {}

export interface Limits { entries: number; totalBytes: number; fileBytes: number }
export const LIMITS: Limits = { entries: 10_000, totalBytes: 500 * 1024 * 1024, fileBytes: 200 * 1024 * 1024 };

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

/** Rejects names that are unsafe on Linux or Windows. */
export function safeSegments(name: string): string[] {
  const segments = name.replace(/\/$/, '').split('/');
  const bad = name.length > 400 || segments.length > 40 || segments.some((s) =>
    s === '' || s === '.' || s === '..' || s.length > 200 || /[\\:*?"<>|\x00-\x1f]/.test(s) ||
    /[. ]$/.test(s) || RESERVED.test(s));
  if (bad) throw new UploadError(`unsafe path in archive: ${JSON.stringify(name.slice(0, 80))}`);
  return segments;
}

export async function extractZip(zipPath: string, target: string, limits: Limits = LIMITS): Promise<void> {
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) => {
    // Windows PowerShell writes backslashes, so yauzl is left to turn them into
    // slashes. It then rejects absolute and '..' paths, and safeSegments checks the rest.
    yauzl.open(zipPath, { lazyEntries: true, autoClose: true },
      (error, file) => (error ? reject(new UploadError('not a readable zip file')) : resolve(file)));
  });

  let entries = 0;
  let total = 0;

  async function write(entry: yauzl.Entry): Promise<void> {
    if (++entries > limits.entries) throw new UploadError('too many files in archive');
    if (entry.generalPurposeBitFlag & 1) throw new UploadError('encrypted archives are not supported');
    const type = (entry.externalFileAttributes >>> 16) & 0o170000;
    if (type !== 0 && type !== 0o100000 && type !== 0o040000) {
      throw new UploadError('links and special files are not allowed');
    }
    const path = join(target, ...safeSegments(entry.fileName));
    if (entry.fileName.endsWith('/')) {
      await mkdir(path, { recursive: true });
      return;
    }
    if (entry.uncompressedSize > limits.fileBytes) throw new UploadError('a file in the archive is too large');
    await mkdir(dirname(path), { recursive: true });
    const source = await new Promise<NodeJS.ReadableStream>((resolve, reject) => {
      zip.openReadStream(entry, (error, stream) => (error ? reject(error) : resolve(stream)));
    });
    // Count real bytes; the sizes written in the archive cannot be trusted.
    const count = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        total += chunk.length;
        if (total > limits.totalBytes) done(new UploadError('archive expands to too much data'));
        else done(null, chunk);
      },
    });
    await pipeline(source, count, createWriteStream(path, { flags: 'wx' }));
  }

  await mkdir(target, { recursive: true });
  try {
    await new Promise<void>((resolve, reject) => {
      zip.on('error', reject);
      zip.on('end', resolve);
      zip.on('entry', (entry: yauzl.Entry) => {
        write(entry).then(() => zip.readEntry(), reject);
      });
      zip.readEntry();
    });
  } catch (error) {
    zip.close();
    if (error instanceof UploadError) throw error;
    throw new UploadError('the archive is damaged or contains conflicting paths');
  }
}
