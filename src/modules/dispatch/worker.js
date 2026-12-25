import { DelayedError, Worker } from 'bullmq';
import { closeRedisClient, createBullMQConnection } from '../../db/redis.js';
import {
  dispatchOrder,
  expireOfferIfOverdue,
  recoverPendingDispatch,
} from './dispatch.service.js';
import {
  DISPATCH_QUEUE_NAME,
  scheduleDispatchRetry,
  scheduleOfferTimeout,
  setDispatchQueueFailureListener,
} from './queue.js';

export { DISPATCH_QUEUE_NAME };

const RECOVERY_SWEEP_INTERVAL_MS = 30_000;
const RECOVERY_FAILURE_RETRY_MS = 5_000;

let sweepTimer = null;
let sweepInFlight = false;
let pendingSweepRequested = false;
let startupSweepDone = false;
let workerStopped = true;

function clearSweepTimer() {
  if (sweepTimer) {
    clearTimeout(sweepTimer);
    sweepTimer = null;
  }
}

export function scheduleRecoverySweep(delayMs = RECOVERY_FAILURE_RETRY_MS) {
  if (workerStopped) return;

  if (sweepInFlight) {
    pendingSweepRequested = true;
    return;
  }

  if (sweepTimer) {
    return;
  }

  sweepTimer = setTimeout(() => {
    sweepTimer = null;
    void runRecoverySweep();
  }, Math.max(delayMs, 0));
  sweepTimer.unref?.();
}

async function runRecoverySweep() {
  if (workerStopped) return;
  if (sweepInFlight) {
    pendingSweepRequested = true;
    return;
  }

  sweepInFlight = true;
  pendingSweepRequested = false;

  try {
    const isStartup = !startupSweepDone;
    const result = await recoverPendingDispatch({ isStartup });
    startupSweepDone = true;
    if (result.overdueOffers > 0 || result.readyOrders > 0) {
      console.log(
        `Dispatch recovery queued ${result.readyOrders} ready order(s) and ${result.overdueOffers} overdue offer(s)`,
      );
    }

    if (result.hadFailure) {
      scheduleRecoverySweep(RECOVERY_FAILURE_RETRY_MS);
    } else if (result.hasWaiting) {
      // Keep sweeping only while something is waiting so an idle app never queries Postgres.
      scheduleRecoverySweep(RECOVERY_SWEEP_INTERVAL_MS);
    }
  } catch (err) {
    console.error('Dispatch recovery sweep failed:', err.message);
    scheduleRecoverySweep(RECOVERY_FAILURE_RETRY_MS);
  } finally {
    sweepInFlight = false;
    if (pendingSweepRequested && !workerStopped) {
      pendingSweepRequested = false;
      scheduleRecoverySweep(RECOVERY_FAILURE_RETRY_MS);
    }
  }
}

async function handleDispatchResult(result, job, token) {
  if (result.action === 'offered') {
    const ok = await scheduleOfferTimeout(result.offerId, result.orderId, result.delayMs);
    if (!ok) {
      scheduleRecoverySweep(RECOVERY_FAILURE_RETRY_MS);
    }
    return;
  }

  if (result.action === 'already_offered') {
    // Ensure a timeout job exists for the active offer without duplicating an existing one.
    const ok = await scheduleOfferTimeout(result.offerId, result.orderId, result.remainingMs);
    if (!ok) {
      scheduleRecoverySweep(RECOVERY_FAILURE_RETRY_MS);
    }
    return;
  }

  if (result.action === 'retry') {
    if (job.name === 'dispatch-retry' && token) {
      try {
        await job.moveToDelayed(Date.now() + result.delayMs, token);
      } catch (err) {
        console.error(`Failed to re-delay retry job [${job.id}]:`, err.message);
        scheduleRecoverySweep(RECOVERY_FAILURE_RETRY_MS);
        throw err;
      }
      throw new DelayedError();
    }

    const ok = await scheduleDispatchRetry(result.orderId, result.delayMs, {
      shortenDelay: result.shortenDelay,
    });
    if (!ok) {
      scheduleRecoverySweep(RECOVERY_FAILURE_RETRY_MS);
    }
  }
}

async function processDispatchJob(job, token) {
  if (job.name === 'offer-timeout') {
    const { offerId, orderId } = job.data;
    const expiry = await expireOfferIfOverdue(offerId);

    if (expiry.action === 'early') {
      try {
        await job.moveToDelayed(Date.now() + expiry.remainingMs, token);
      } catch (err) {
        console.error(`Failed to re-delay early offer-timeout [${job.id}]:`, err.message);
        scheduleRecoverySweep(RECOVERY_FAILURE_RETRY_MS);
        throw err;
      }
      throw new DelayedError();
    }

    if (expiry.action === 'expired') {
      const dispatchResult = await dispatchOrder(expiry.orderId ?? orderId);
      await handleDispatchResult(dispatchResult, job, token);
    }
    return;
  }

  if (job.name === 'dispatch-order' || job.name === 'dispatch-retry') {
    const { orderId } = job.data;
    const dispatchResult = await dispatchOrder(orderId);
    await handleDispatchResult(dispatchResult, job, token);
    return;
  }

  console.warn(`Ignoring unknown dispatch job name: ${job.name} [${job.id}]`);
}

/**
 * Starts the in-process BullMQ dispatch worker and triggers one startup recovery sweep
 * once Redis is ready. Repeats the sweep only while orders/offers are waiting.
 */
export function startDispatchWorker() {
  workerStopped = false;
  startupSweepDone = false;
  setDispatchQueueFailureListener(() => {
    scheduleRecoverySweep(RECOVERY_FAILURE_RETRY_MS);
  });

  const connection = createBullMQConnection('dispatch-worker');

  const worker = new Worker(
    DISPATCH_QUEUE_NAME,
    async (job, token) => {
      await processDispatchJob(job, token);
    },
    {
      connection,
      concurrency: 5,
    },
  );

  worker.on('ready', () => {
    console.log(`Dispatch worker ready on queue "${DISPATCH_QUEUE_NAME}"`);
    scheduleRecoverySweep(0);
  });

  worker.on('failed', (job, err) => {
    console.error(`Dispatch job failed [${job?.id ?? 'unknown'}]:`, err.message);
    scheduleRecoverySweep(RECOVERY_FAILURE_RETRY_MS);
  });

  worker.on('error', (err) => {
    console.error('Dispatch worker error:', err.message);
  });

  async function close() {
    workerStopped = true;
    clearSweepTimer();
    setDispatchQueueFailureListener(null);

    if (connection.status === 'ready') {
      await worker.close();
    } else {
      await worker.close(true);
    }
    await closeRedisClient(connection);
  }

  return { worker, close };
}
