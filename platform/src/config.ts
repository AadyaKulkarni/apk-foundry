import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));

export interface S3Settings { endpoint: string; bucket: string; accessKeyId: string; secretAccessKey: string }

/** Any OpenAI-compatible endpoint, used only to explain failed builds. */
export interface LlmSettings { baseUrl: string; apiKey: string; model: string }

export interface Config {
  /** Artifacts go to local disk unless an S3-compatible server is configured. */
  s3: S3Settings | undefined;
  databaseUrl: string;
  redisUrl: string;
  dataDir: string;
  runnerScript: string;
  queueName: string;
  tokens: Map<string, string>; // token -> owner
  host: string;
  port: number;
  secureCookie: boolean;
  cookieSecret: string | undefined;
  runtime: string;
  allowUnsandboxed: boolean;
  concurrency: number;
  timeoutSeconds: number;
  llm?: LlmSettings;
  /** Lets a metrics scraper read /metrics without an invite token. */
  metricsToken?: string;
  metricsWindowHours: number;
  /** Expo and Flet builds compile more and take much longer. */
  expoTimeoutSeconds: number;
  maxAttempts: number;
  maxUploadBytes: number;
  maxActivePerOwner: number;
  retentionHours: number;
  lockDurationMs: number;
  reconcileMs: number;
}

export function parseTokens(text: string): Map<string, string> {
  const tokens = new Map<string, string>();
  for (const pair of text.split(',').map((p) => p.trim()).filter(Boolean)) {
    const colon = pair.indexOf(':');
    const owner = pair.slice(0, colon);
    const token = pair.slice(colon + 1);
    if (colon < 1 || token.length < 16 || token === 'change-this-to-a-long-random-string') {
      throw new Error('APKF_TOKENS needs name:token pairs with your own tokens of 16 characters or more');
    }
    tokens.set(token, owner);
  }
  return tokens;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const number = (value: string | undefined, fallback: number) => (value ? Number(value) : fallback);
  return {
    s3: env.APKF_S3_ENDPOINT ? {
      endpoint: env.APKF_S3_ENDPOINT,
      bucket: env.APKF_S3_BUCKET ?? 'apkf',
      accessKeyId: env.APKF_S3_ACCESS_KEY ?? '',
      secretAccessKey: env.APKF_S3_SECRET_KEY ?? '',
    } : undefined,
    // All three are needed: without a model name there is nothing to call, and
    // guessing one would send the build log somewhere the operator did not choose.
    llm: env.APKF_LLM_API_KEY && env.APKF_LLM_MODEL && env.APKF_LLM_BASE_URL ? {
      baseUrl: env.APKF_LLM_BASE_URL,
      apiKey: env.APKF_LLM_API_KEY,
      model: env.APKF_LLM_MODEL,
    } : undefined,
    metricsToken: env.APKF_METRICS_TOKEN,
    metricsWindowHours: number(env.APKF_METRICS_WINDOW_HOURS, 168),
    databaseUrl: env.DATABASE_URL ?? 'postgres://apkf:apkf@127.0.0.1:55432/apkf',
    redisUrl: env.REDIS_URL ?? 'redis://127.0.0.1:56379',
    dataDir: resolve(env.APKF_DATA_DIR ?? resolve(repoRoot, 'data')),
    runnerScript: resolve(repoRoot, 'scripts/build-apk.ps1'),
    queueName: env.APKF_QUEUE ?? 'apkf-builds',
    tokens: parseTokens(env.APKF_TOKENS ?? ''),
    host: env.APKF_HOST ?? '127.0.0.1',
    // Not 8080, which Jenkins, Tomcat and others often hold.
    port: number(env.APKF_PORT, 8090),
    secureCookie: env.APKF_SECURE_COOKIE === '1',
    cookieSecret: env.APKF_COOKIE_SECRET,
    runtime: env.APKF_RUNTIME ?? '',
    allowUnsandboxed: env.APKF_ALLOW_UNSANDBOXED === '1',
    concurrency: number(env.APKF_CONCURRENCY, 1),
    timeoutSeconds: number(env.APKF_TIMEOUT_SECONDS, 900),
    expoTimeoutSeconds: number(env.APKF_EXPO_TIMEOUT_SECONDS, 2400),
    maxAttempts: 3,
    maxUploadBytes: number(env.APKF_MAX_UPLOAD_MB, 50) * 1024 * 1024,
    maxActivePerOwner: number(env.APKF_MAX_ACTIVE, 3),
    retentionHours: number(env.APKF_RETENTION_HOURS, 24),
    lockDurationMs: 30_000,
    reconcileMs: 15_000,
  };
}
