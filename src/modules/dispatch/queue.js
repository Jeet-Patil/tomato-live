import { randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { env } from '../../config/env.js';
import { closeRedisClient } from '../../db/redis.js';

export const DISPATCH_QUEUE_NAME = 'dispatch';

const ENQUEUE_TIMEOUT_MS = 2_000;

let queueConnection = null;
let dispatchQueue = null;
let connectPromise = null;
let failureListener = null;

/**
 * Registers a callback invoked whenever enqueueing a dispatch job or timer fails,
 * so the worker can schedule a recovery sweep without creating circular imports.
 */
export function setDispatchQueueFailureListener(fn) {
  failureListener = typeof fn === 'function' ? fn : null;
}

function notifyFailure(context, err) {
  console.error(`Failed to ${context}:`, err.message);
  if (failureListener) {
    try {
      failureListener(context, err);
    } catch {
      // Never let a recovery hook break the caller.
    }
  }
}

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

function waitForReadyEvent(conn) {
  return new Promise((resolve, reject) => {
    if (conn.status === 'ready') {
      resolve();
      return;
    }
    const onReady = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error(`Redis connection closed before becoming ready (status: ${conn.status})`));
    };
    const onEnd = () => {
      cleanup();
      reject(new Error('Redis connection ended'));
    };
    const cleanup = () => {
      conn.off('ready', onReady);
      conn.off('close', onClose);
      conn.off('end', onEnd);
    };
    conn.once('ready', onReady);
    conn.once('close', onClose);
    conn.once('end', onEnd);
  });
}

async function ensureQueueReady() {
  const queue = getDispatchQueue();
  if (queueConnection.status === 'ready') return queue;

  if (queueConnection.status === 'wait') {
    if (!connectPromise) {
      const conn = queueConnection;
      const readyWait = waitForReadyEvent(conn);
      connectPromise = Promise.all([conn.connect(), readyWait]).finally(() => {
        connectPromise = null;
      });
    }
  } else if (queueConnection.status === 'connecting' || queueConnection.status === 'connect') {
    if (!connectPromise) {
      const conn = queueConnection;
      connectPromise = waitForReadyEvent(conn).finally(() => {
        connectPromise = null;
      });
    }
  }

  if (connectPromise) {
    await withTimeout(connectPromise, ENQUEUE_TIMEOUT_MS, 'Redis connect');
    if (queueConnection.status === 'ready') return queue;
  }

  throw new Error(`Dispatch queue Redis is not ready (status: ${queueConnection.status})`);
}

/**
 * Adds a deduplicated delayed job by deterministic `jobId` (no colons, as required by BullMQ).
 * - If an existing job is waiting/delayed/prioritized/active, it is kept (returns true).
 * - If an existing job is completed/failed, it is removed first so the new job is never dropped.
 */
async function addUniqueJob({ name, data, jobId, delayMs = 0, shortenDelay = false }) {
  const queue = await ensureQueueReady();

  const existing = await withTimeout(
    queue.getJob(jobId),
    ENQUEUE_TIMEOUT_MS,
    `Lookup ${name} job ${jobId}`,
  );

  if (existing) {
    const state = await withTimeout(
      existing.getState(),
      ENQUEUE_TIMEOUT_MS,
      `Check state for ${name} job ${jobId}`,
    );

    if (
      state === 'waiting' ||
      state === 'waiting-children' ||
      state === 'prioritized' ||
      state === 'active'
    ) {
      return true;
    }

    if (state === 'delayed') {
      if (shortenDelay) {
        if (delayMs === 0 && typeof existing.promote === 'function') {
          await withTimeout(
            existing.promote(),
            ENQUEUE_TIMEOUT_MS,
            `Promote delayed ${name} job ${jobId}`,
          );
        } else if (typeof existing.changeDelay === 'function') {
          const currentRemainingMs = Math.max(
            (existing.timestamp ?? Date.now()) + (existing.delay ?? 0) - Date.now(),
            0,
          );
          if (delayMs < currentRemainingMs) {
            await withTimeout(
              existing.changeDelay(Math.max(delayMs, 0)),
              ENQUEUE_TIMEOUT_MS,
              `Shorten delay for ${name} job ${jobId}`,
            );
          }
        }
      }
      return true;
    }

    // Stale completed or failed job with the same jobId would cause BullMQ to silently drop add().
    await withTimeout(
      existing.remove(),
      ENQUEUE_TIMEOUT_MS,
      `Remove stale ${name} job ${jobId}`,
    ).catch(() => {});
  }

  await withTimeout(
    queue.add(name, data, {
      jobId,
      ...(delayMs > 0 ? { delay: delayMs } : {}),
      removeOnComplete: true,
      removeOnFail: true,
    }),
    ENQUEUE_TIMEOUT_MS,
    `Enqueue ${name} job ${jobId}`,
  );

  return true;
}

/**
 * Enqueues an immediate dispatch job for a READY order after the DB transaction commits.
 * Uses a unique jobId per enqueue so an active, completed, or failed job can never drop it.
 * Never throws or hangs the HTTP request if Redis is unavailable.
 */
export async function enqueueDispatchJob(orderId) {
  try {
    const queue = await ensureQueueReady();
    const jobId = `dispatch-${orderId}-${randomUUID()}`;

    await withTimeout(
      queue.add(
        'dispatch-order',
        { orderId },
        {
          jobId,
          removeOnComplete: true,
          removeOnFail: true,
        },
      ),
      ENQUEUE_TIMEOUT_MS,
      'Dispatch enqueue',
    );
    return true;
  } catch (err) {
    notifyFailure(`enqueue dispatch job for order ${orderId}`, err);
    return false;
  }
}

/**
 * Schedules at most one delayed retry job per order.
 * Never throws; triggers the recovery hook on failure.
 */
export async function scheduleDispatchRetry(orderId, delayMs, { shortenDelay = false } = {}) {
  try {
    return await addUniqueJob({
      name: 'dispatch-retry',
      data: { orderId },
      jobId: `retry-${orderId}`,
      delayMs: Math.max(Math.ceil(delayMs), 100),
      shortenDelay,
    });
  } catch (err) {
    notifyFailure(`schedule retry for order ${orderId}`, err);
    return false;
  }
}

/**
 * Returns true if the order already has a live retry job (waiting/delayed/prioritized/active).
 * On Redis error, returns false so recovery errs on the side of re-enqueueing.
 */
export async function hasScheduledRetryJob(orderId) {
  try {
    const queue = await ensureQueueReady();
    const existing = await withTimeout(
      queue.getJob(`retry-${orderId}`),
      ENQUEUE_TIMEOUT_MS,
      `Lookup retry job for order ${orderId}`,
    );
    if (!existing) return false;
    const state = await withTimeout(
      existing.getState(),
      ENQUEUE_TIMEOUT_MS,
      `Check state for retry job ${orderId}`,
    );
    return (
      state === 'waiting' ||
      state === 'waiting-children' ||
      state === 'prioritized' ||
      state === 'delayed' ||
      state === 'active'
    );
  } catch (err) {
    notifyFailure(`check scheduled retry for order ${orderId}`, err);
    return false;
  }
}

/**
 * Schedules a delayed offer-expiry job for a newly created or recovered PENDING offer.
 * Never throws; triggers the recovery hook on failure.
 */
export async function scheduleOfferTimeout(offerId, orderId, delayMs) {
  try {
    return await addUniqueJob({
      name: 'offer-timeout',
      data: { offerId, orderId },
      jobId: `timeout-${offerId}`,
      delayMs: Math.max(Math.ceil(delayMs), 0),
      shortenDelay: delayMs === 0,
    });
  } catch (err) {
    notifyFailure(`schedule offer timeout for offer ${offerId}`, err);
    return false;
  }
}

export async function closeDispatchQueue() {
  connectPromise = null;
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
