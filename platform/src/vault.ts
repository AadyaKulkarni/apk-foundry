// AES-256-GCM for signing keys at rest. The master key is held by the signer only.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

export function loadMasterKey(env: NodeJS.ProcessEnv = process.env): Buffer {
  const hex = env.APKF_MASTER_KEY ?? '';
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error('APKF_MASTER_KEY must be 64 hex characters. Create it once with: npm run keys -- init');
  }
  return Buffer.from(hex, 'hex');
}

/** `context` ties a ciphertext to its row, so rows cannot be swapped around. */
export function seal(key: Buffer, data: Buffer, context: string): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(context));
  const body = Buffer.concat([cipher.update(data), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

export function unseal(key: Buffer, sealed: Buffer, context: string): Buffer {
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12), { authTagLength: 16 })
    .setAAD(Buffer.from(context))
    .setAuthTag(sealed.subarray(12, 28));
  return Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]);
}
