// Downloads a public GitHub repository as a zip. The host is fixed, so a
// submitted address cannot make the server fetch anything else.
import { createWriteStream } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { UploadError } from './unzip.ts';

export function archiveUrl(repo: string, ref = 'HEAD'): string {
  const match = /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/.exec(repo);
  if (!match || /^\.+$/.test(match[2])) throw new UploadError('use an address like https://github.com/owner/repo');
  if (!/^[A-Za-z0-9_][A-Za-z0-9._/-]{0,100}$/.test(ref) || ref.includes('..') || ref.includes('//')) {
    throw new UploadError('that branch, tag or commit name is not allowed');
  }
  return `https://codeload.github.com/${match[1]}/${match[2]}/zip/${ref}`;
}

export async function downloadRepo(url: string, target: string, maxBytes: number): Promise<void> {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(60_000) })
    .catch(() => undefined);
  if (!response?.ok || !response.body) {
    throw new UploadError('could not download the repository; check that it is public and the branch exists');
  }
  let total = 0;
  const cap = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      total += chunk.length;
      if (total > maxBytes) done(new UploadError('the repository is too large'));
      else done(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(response.body as never), cap, createWriteStream(target));
}
