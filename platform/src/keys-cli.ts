// Key management, run on the signer's machine. Deliberately not part of the web API.
//   npm run keys -- init
//   npm run keys -- list
//   npm run keys -- export <owner> <package> <file.p12>
//   npm run keys -- import <owner> <package> <keystore> <alias> <password-file>
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dockerApkTool } from './apktool.ts';
import { loadConfig } from './config.ts';
import { Store } from './db.ts';
import { keyContext } from './signer.ts';
import { loadMasterKey, seal, unseal } from './vault.ts';

const [command, ...args] = process.argv.slice(2);
// Paths are given relative to where the command was typed (also with Windows drive letters).
const from = (path: string) => resolve(process.env.INIT_CWD ?? process.cwd(), path);

if (command === 'init') {
  const file = fileURLToPath(new URL('../.env.signer', import.meta.url));
  await writeFile(file, `APKF_MASTER_KEY=${randomBytes(32).toString('hex')}\n`, { flag: 'wx', mode: 0o600 })
    .then(() => console.log(`Created ${file}\nBack it up. Without it the signing keys are lost and apps cannot be updated.`))
    .catch((error) => {
      if (error.code !== 'EEXIST') throw error;
      console.log(`${file} already exists; left as it is.`);
    });
} else {
  const config = loadConfig();
  const store = new Store(config.databaseUrl);
  await store.migrate();
  try {
    if (command === 'list') {
      console.table(await store.listKeys());
    } else if (command === 'export' && args.length === 3) {
      const [owner, name, file] = args;
      const key = await store.getKey(owner, name);
      if (!key) throw new Error('no such key');
      const master = loadMasterKey();
      await writeFile(from(file), unseal(master, key.keystore, keyContext(owner, name, 'keystore')), { flag: 'wx', mode: 0o600 });
      await writeFile(from(`${file}.password`), unseal(master, key.password, keyContext(owner, name, 'password')), { flag: 'wx', mode: 0o600 });
      console.log(`Wrote ${file} and ${file}.password (alias ${key.alias}). Anyone with both can sign as you.`);
    } else if (command === 'import' && args.length === 5) {
      const [owner, name, file, alias, passwordFile] = args;
      const data = await readFile(from(file));
      const password = (await readFile(from(passwordFile), 'utf8')).replace(/\r?\n$/, '');
      const master = loadMasterKey();
      const tool = dockerApkTool('apk-foundry/android-builder:m4', config.runtime);
      const added = await store.addKey(owner, name, {
        alias,
        keystore: seal(master, data, keyContext(owner, name, 'keystore')),
        password: seal(master, Buffer.from(password), keyContext(owner, name, 'password')),
        cert_sha256: await tool.fingerprint({ data, alias, password }),
      });
      if (!added) throw new Error('that package already has a key; it was not replaced');
      console.log('Imported.');
    } else {
      console.error('commands: init | list | export <owner> <package> <file> | import <owner> <package> <keystore> <alias> <password-file>');
      process.exitCode = 1;
    }
  } finally {
    await store.close();
  }
}
