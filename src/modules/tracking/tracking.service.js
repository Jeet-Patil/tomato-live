import { AppError } from '../../shared/errors.js';
import { getOrderById } from '../orders/orders.service.js';
import { onTrackingReconnect, subscribeOrderEvents } from './tracking.pubsub.js';

export const HEARTBEAT_INTERVAL_MS = 15_000;
const TERMINAL_STATUSES = new Set(['DELIVERED', 'CANCELLED']);

const activeStreams = new Set();
let shuttingDown = false;

/**
 * Projects an order object (from getOrderById) to the SSE tracking payload.
 * Field names intentionally match the existing order JSON (snake_case).
 */
export function formatTrackingPayload(order) {
  return {
    id: order.id,
    status: order.status,
    total: order.total,
    payment_status: order.payment_status,
    rider_id: order.rider_id,
    updated_at: order.updated_at,
  };
}

function payloadSignature(payload) {
  const updatedAt =
    payload.updated_at instanceof Date
      ? payload.updated_at.toISOString()
      : String(payload.updated_at);
  return JSON.stringify([
    payload.status,
    payload.total,
    payload.payment_status,
    payload.rider_id,
    updatedAt,
  ]);
}

function setSseHeadersAndFlush(res) {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
}

function writeSseEvent(res, event, data) {
  if (res.writableEnded || res.destroyed) return false;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  return true;
}

function writeSseComment(res, comment) {
  if (res.writableEnded || res.destroyed) return false;
  res.write(`: ${comment}\n\n`);
  return true;
}

function endStreamWithOrder(res, event, payload) {
  writeSseEvent(res, event, payload);
  writeSseEvent(res, 'end', { id: payload.id, status: payload.status });
  if (!res.writableEnded && !res.destroyed) {
    res.end();
  }
}

/**
 * Opens an SSE tracking stream for an order.
 *
 * Flow:
 *   1. Validate existence and access rules via getOrderById (normal JSON errors before SSE headers).
 *   2. If already DELIVERED or CANCELLED, send snapshot + end and close without subscribing.
 *   3. Subscribe to Redis order:<id>:events BEFORE reading the authoritative snapshot.
 *   4. Send SSE headers and flush, start 15s heartbeat (no DB query), and emit snapshot.
 *   5. Serialize DB re-reads per stream so an older state is never sent after a newer one.
 *   6. On reconnect, re-read all open streams.
 *   7. Clean up timers and subscriptions on res 'close'.
 */
export async function streamOrderTracking({ req, res, user, orderId }) {
  if (shuttingDown) {
    throw AppError.serviceUnavailable('Server is shutting down', 'SERVER_SHUTTING_DOWN');
  }

  // 1. Reuse GET /api/orders/:id access rules before sending any SSE headers.
  const initialCheck = await getOrderById({ user, orderId });

  if (shuttingDown) {
    throw AppError.serviceUnavailable('Server is shutting down', 'SERVER_SHUTTING_DOWN');
  }

  // 2. If already finished, emit snapshot + end and close without touching Redis pub/sub.
  if (TERMINAL_STATUSES.has(initialCheck.status)) {
    setSseHeadersAndFlush(res);
    endStreamWithOrder(res, 'snapshot', formatTrackingPayload(initialCheck));
    return;
  }

  let closed = false;
  let unsubscribeOrder = null;
  let unsubscribeReconnect = null;
  let heartbeatTimer = null;
  let snapshotSent = false;
  let lastSignature = null;
  let inFlight = false;
  let pendingRead = false;

  const streamHandle = {
    close() {
      cleanup();
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    },
  };

  function cleanup() {
    if (closed) return;
    closed = true;

    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }

    activeStreams.delete(streamHandle);

    if (unsubscribeReconnect) {
      unsubscribeReconnect();
      unsubscribeReconnect = null;
    }

    if (unsubscribeOrder) {
      unsubscribeOrder();
      unsubscribeOrder = null;
    }
  }

  // Track client disconnects even if they happen while waiting for Redis SUBSCRIBE.
  const onClose = () => cleanup();
  res.once('close', onClose);
  res.once('error', onClose);

  function triggerRead() {
    if (closed) return;
    if (inFlight) {
      pendingRead = true;
      return;
    }
    void drainReads();
  }

  async function drainReads() {
    if (closed || inFlight) return;
    inFlight = true;

    try {
      while (!closed) {
        pendingRead = false;

        let order;
        try {
          order = await getOrderById({ user, orderId });
        } catch (err) {
          if (closed) return;
          if (err instanceof AppError && (err.statusCode === 403 || err.statusCode === 404)) {
            streamHandle.close();
            return;
          }
          console.error(`Failed to re-read order ${orderId} for tracking stream:`, err.message);
          if (!pendingRead) break;
          continue;
        }

        if (closed) return;

        const payload = formatTrackingPayload(order);
        const signature = payloadSignature(payload);

        if (!snapshotSent) {
          snapshotSent = true;
          lastSignature = signature;

          if (TERMINAL_STATUSES.has(payload.status)) {
            endStreamWithOrder(res, 'snapshot', payload);
            cleanup();
            return;
          }

          writeSseEvent(res, 'snapshot', payload);
        } else if (signature !== lastSignature) {
          lastSignature = signature;

          if (TERMINAL_STATUSES.has(payload.status)) {
            endStreamWithOrder(res, 'status', payload);
            cleanup();
            return;
          }

          writeSseEvent(res, 'status', payload);
        }

        if (!pendingRead) break;
      }
    } finally {
      inFlight = false;
      if (pendingRead && !closed) {
        void drainReads();
      }
    }
  }

  // 3. Subscribe BEFORE reading the snapshot so updates during the snapshot read are never lost.
  try {
    unsubscribeOrder = await subscribeOrderEvents(orderId, triggerRead);
  } catch (err) {
    cleanup();
    res.off('close', onClose);
    res.off('error', onClose);
    console.error(`Failed to subscribe to order events for ${orderId}:`, err.message);
    throw AppError.serviceUnavailable(
      'Realtime tracking is temporarily unavailable',
      'TRACKING_UNAVAILABLE',
    );
  }

  if (closed || req.destroyed || res.destroyed || res.writableEnded || shuttingDown) {
    cleanup();
    if (!res.headersSent && !res.writableEnded && !res.destroyed) {
      throw AppError.serviceUnavailable('Server is shutting down', 'SERVER_SHUTTING_DOWN');
    }
    return;
  }

  unsubscribeReconnect = onTrackingReconnect(triggerRead);
  activeStreams.add(streamHandle);

  // 4. Send SSE headers and flush immediately.
  setSseHeadersAndFlush(res);

  // 5. Heartbeat comment every 15s (no DB query).
  heartbeatTimer = setInterval(() => {
    if (closed) return;
    writeSseComment(res, 'heartbeat');
  }, HEARTBEAT_INTERVAL_MS);
  heartbeatTimer.unref?.();

  // 6. Read and send the initial snapshot after subscription is confirmed.
  triggerRead();
}

/**
 * Closes all open SSE tracking streams before server.close() so shutdown does not hang.
 */
export function closeTrackingStreams() {
  shuttingDown = true;
  for (const stream of Array.from(activeStreams)) {
    stream.close();
  }
  activeStreams.clear();
}
