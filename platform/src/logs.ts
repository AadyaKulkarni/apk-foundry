// Build logs live in one Redis Stream per job. The entry ID doubles as the
// SSE Last-Event-ID, so a reconnecting browser resumes where it stopped.
import { Redis } from 'ioredis';

export interface LogEntry { id: string; line?: string; end?: string }

const MAX_ENTRIES = 20_000;
const KEEP_SECONDS = 24 * 3600;
const key = (jobId: string) => `apkf:logs:${jobId}`;

export class Logs {
  readonly redis: Redis;

  constructor(url: string) {
    this.redis = new Redis(url);
    this.redis.on('error', (error) => console.error('redis:', error.message));
  }

  async append(jobId: string, lines: string[]): Promise<void> {
    if (lines.length === 0) return;
    const pipeline = this.redis.pipeline();
    for (const line of lines) pipeline.xadd(key(jobId), 'MAXLEN', '~', MAX_ENTRIES, '*', 'line', line);
    pipeline.expire(key(jobId), KEEP_SECONDS);
    await pipeline.exec();
  }

  async end(jobId: string, state: string): Promise<void> {
    await this.redis.xadd(key(jobId), '*', 'end', state);
    await this.redis.expire(key(jobId), KEEP_SECONDS);
  }

  async read(jobId: string, after: string): Promise<LogEntry[]> {
    const rows = await this.redis.xrange(key(jobId), `(${after}`, '+', 'COUNT', 500);
    return rows.map(([id, [field, value]]) => ({ id, [field as 'line' | 'end']: value }));
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }
}
