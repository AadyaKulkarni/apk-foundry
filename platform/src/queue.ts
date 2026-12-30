import { Queue } from 'bullmq';
import type { Config } from './config.ts';

export const signQueueName = (config: Config) => `${config.queueName}-sign`;

export function buildQueue(config: Config, name = config.queueName) {
  const queue = new Queue<{ id: string }>(name, { connection: { url: config.redisUrl } });
  queue.on('error', (error) => console.error('queue:', error.message));
  return queue;
}

export async function enqueue(queue: ReturnType<typeof buildQueue>, config: Config, id: string): Promise<void> {
  // Using the job id as the queue id makes a repeated enqueue harmless.
  await queue.add('build', { id }, {
    jobId: id,
    attempts: config.maxAttempts,
    backoff: { type: 'fixed', delay: 2000 },
    removeOnComplete: true,
    removeOnFail: true,
  });
}
