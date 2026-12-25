import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { env } from '../../config/env.js';
import { closeRedisClient } from '../../db/redis.js';
import { DISPATCH_QUEUE_NAME } from './worker.js';

const ENQUEUE_TIMEOUT_MS = 2_000;

let queueConnection = null;
let dispatchQueue = null;

function getDispatchQueue() {
  if (dispatchQueue) return dispatchQueue;

  queueConnection = new Redis(env.REDIS_URL, {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: ENQUEUE_TIMEOUT_MS,
    retryStrategy: (times) => Math.min(times * 500, 5_000),
  });

  queueConnection.on('error', (err) => {
    console.error('Redis client error (dispatch-queue):', err.message);
  });

  dispatchQueue = new Queue(DISPATCH_QUEUE_NAME, {
    connection: queueConnection,
  });

  dispatchQueue.on('error', (err) => {
    console.error('Dispatch queue error:', err.message);
  });

  return dispatchQueue;
}

function withTimeout(promise, ms, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
    timer.unref?.();
  });

  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Enqueues a dispatch job for a READY order after the DB transaction commits.
 * Never throws or hangs the HTTP request if Redis is unavailable.
 */
export async function enqueueDispatchJob(orderId) {
  try {
    const queue = getDispatchQueue();
    if (queueConnection.status === 'wait') {
      await withTimeout(queueConnection.connect(), ENQUEUE_TIMEOUT_MS, 'Redis connect');
    }
    await withTimeout(
      queue.add(
        'dispatch-order',
        { orderId },
        {
          jobId: orderId,
          removeOnComplete: true,
        },
      ),
      ENQUEUE_TIMEOUT_MS,
      'Dispatch enqueue',
    );
    return true;
  } catch (err) {
    console.error(`Failed to enqueue dispatch job for order ${orderId}:`, err.message);
    return false;
  }
}

export async function closeDispatchQueue() {
  if (dispatchQueue) {
    const q = dispatchQueue;
    dispatchQueue = null;
    await q.close().catch(() => {});
  }
  if (queueConnection) {
    const conn = queueConnection;
    queueConnection = null;
    await closeRedisClient(conn).catch(() => {});
  }
}
