import yazl from 'yazl';

export interface Item { name: string; content?: string | Buffer; mode?: number }

export async function zipOf(items: Item[]): Promise<Buffer> {
  const zip = new yazl.ZipFile();
  for (const item of items) zip.addBuffer(Buffer.from(item.content ?? ''), item.name, { mode: item.mode });
  zip.end();
  const chunks: Buffer[] = [];
  for await (const chunk of zip.outputStream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** yazl refuses to write bad names, so rename afterwards in both zip headers. */
export function rename(zip: Buffer, from: string, to: string): Buffer {
  if (from.length !== to.length) throw new Error('names must be the same length');
  return Buffer.from(zip.toString('latin1').replaceAll(from, to), 'latin1');
}

export const project = (behaviour: string, extra: Item[] = []): Item[] => [
  { name: 'demo/settings.gradle', content: "include ':app'\n" },
  { name: 'demo/app/build.gradle', content: "plugins { id 'com.android.application' }\nandroid { compileSdk 37 }\n" },
  { name: 'demo/behaviour.txt', content: behaviour },
  ...extra,
];
