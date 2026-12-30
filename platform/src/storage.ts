// Where APKs are kept: local disk, or any S3-compatible server.
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, mkdir, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  CreateBucketCommand, DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, ListObjectsV2Command,
  PutObjectCommand, S3Client,
} from '@aws-sdk/client-s3';
import type { Config, S3Settings } from './config.ts';
import { safeSegments } from './unzip.ts';

export const unsignedKey = (jobId: string, name: string) => `unsigned/${jobId}/${name}`;
export const signedKey = (jobId: string, name: string) => `signed/${jobId}/${name}`;

export interface Storage {
  init(): Promise<void>;
  put(key: string, file: string): Promise<void>;
  /** Copies an object into a local file. */
  fetch(key: string, file: string): Promise<void>;
  open(key: string): Promise<{ stream: Readable; size: number } | undefined>;
  /** Deletes everything under a folder. */
  remove(prefix: string): Promise<void>;
  close(): void;
}

function localStorage(root: string): Storage {
  const path = (key: string) => join(root, ...safeSegments(key));
  return {
    async init() {},
    async put(key, file) {
      await mkdir(dirname(path(key)), { recursive: true });
      await copyFile(file, path(key));
    },
    async fetch(key, file) {
      await copyFile(path(key), file);
    },
    async open(key) {
      const info = await stat(path(key)).catch(() => undefined);
      return info ? { stream: createReadStream(path(key)), size: info.size } : undefined;
    },
    async remove(prefix) {
      await rm(path(prefix), { recursive: true, force: true });
    },
    close() {},
  };
}

function s3Storage(settings: S3Settings): Storage {
  const client = new S3Client({
    endpoint: settings.endpoint,
    region: 'auto',
    forcePathStyle: true,
    credentials: { accessKeyId: settings.accessKeyId, secretAccessKey: settings.secretAccessKey },
    // Several S3-compatible servers do not accept the newer default checksums.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  });
  const Bucket = settings.bucket;

  async function open(key: string) {
    try {
      const object = await client.send(new GetObjectCommand({ Bucket, Key: key }));
      return { stream: object.Body as Readable, size: object.ContentLength! };
    } catch (error) {
      if ((error as Error).name === 'NoSuchKey') return undefined;
      throw error;
    }
  }

  return {
    async init() {
      // The server may still be starting.
      for (let attempt = 1; ; attempt++) {
        try {
          await client.send(new HeadBucketCommand({ Bucket }))
            .catch(() => client.send(new CreateBucketCommand({ Bucket })));
          return;
        } catch (error) {
          if ((error as Error).name === 'BucketAlreadyOwnedByYou') return;
          if (attempt >= 30) throw error;
          await sleep(1000);
        }
      }
    },
    async put(key, file) {
      const { size } = await stat(file);
      await client.send(new PutObjectCommand({ Bucket, Key: key, Body: createReadStream(file), ContentLength: size }));
    },
    async fetch(key, file) {
      const object = await open(key);
      if (!object) throw new Error(`missing object ${key}`);
      await pipeline(object.stream, createWriteStream(file));
    },
    open,
    async remove(prefix) {
      const listed = await client.send(new ListObjectsV2Command({ Bucket, Prefix: `${prefix}/` }));
      for (const item of listed.Contents ?? []) await client.send(new DeleteObjectCommand({ Bucket, Key: item.Key }));
    },
    close() {
      client.destroy();
    },
  };
}

export const createStorage = (config: Config): Storage =>
  config.s3 ? s3Storage(config.s3) : localStorage(join(config.dataDir, 'artifacts'));
