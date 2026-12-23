import { Worker } from 'bullmq';
import { closeRedisClient, createBullMQConnection } from '../../db/redis.js';

export const DISPATCH_QUEUE_NAME = 'dispatch';

/**
 * Starts the in-process BullMQ dispatch worker.
 * Business logic will be wired into the processor when M4 dispatch is implemented.
 */
export function startDispatchWorker() {
  const connection = createBullMQConnection('dispatch-worker');

  const worker = new Worker(
    DISPATCH_QUEUE_NAME,
    async (job) => {
      console.log(`Dispatch job received (skeleton): ${job.name} [${job.id}]`);
    },
    {
      connection,
      concurrency: 5,
    },
  );

  worker.on('ready', () => {
    console.log(`Dispatch worker ready on queue "${DISPATCH_QUEUE_NAME}"`);
  });

  worker.on('failed', (job, err) => {
    console.error(`Dispatch job failed [${job?.id ?? 'unknown'}]:`, err.message);
  });

  worker.on('error', (err) => {
    console.error('Dispatch worker error:', err.message);
  });

  async function close() {
    if (connection.status === 'ready') {
      await worker.close();
    } else {
      await worker.close(true);
    }
    await closeRedisClient(connection);
  }

  return { worker, close };
}
