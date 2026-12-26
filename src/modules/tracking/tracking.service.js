import { AppError } from '../../shared/errors.js';
import { getOrderForTracking } from '../orders/orders.service.js';
import {
  getRiderLocation,
  RIDER_LOCATION_TTL_SECONDS,
} from '../riders/riderLocation.store.js';
import { calculateEta } from './eta.js';
import {
  onTrackingReconnect,
  subscribeOrderEvents,
  subscribeRiderLocation,
} from './tracking.pubsub.js';

export const HEARTBEAT_INTERVAL_MS = 15_000;
const STALE_AFTER_MS = RIDER_LOCATION_TTL_SECONDS * 1_000;
const TERMINAL_STATUSES = new Set(['DELIVERED', 'CANCELLED']);

const activeStreams = new Set();
let shuttingDown = false;

/**
 * Projects an order object to the SSE tracking payload.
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

function locationSignature(loc) {
  if (!loc) return 'null';
  return JSON.stringify([loc.rider_id, loc.lat, loc.lng, loc.recorded_at, loc.stale]);
}

function parseRiderLocationMessage(riderId, rawMessage) {
  if (typeof rawMessage !== 'string') return null;
  let parsed;
  try {
    parsed = JSON.parse(rawMessage);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const { lat, lng, recorded_at: recordedAt } = parsed;
  if (
    typeof lat !== 'number' ||
    !Number.isFinite(lat) ||
    typeof lng !== 'number' ||
    !Number.isFinite(lng) ||
    typeof recordedAt !== 'string'
  ) {
    return null;
  }
  return {
    rider_id: riderId,
    lat,
    lng,
    recorded_at: recordedAt,
    stale: false,
  };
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

function endStreamWithSnapshot(res, order) {
  const payload = {
    ...formatTrackingPayload(order),
    rider_location: null,
    eta: null,
  };
  writeSseEvent(res, 'snapshot', payload);
  writeSseEvent(res, 'end', { id: order.id, status: order.status });
  if (!res.writableEnded && !res.destroyed) {
    res.end();
  }
}

/**
 * Opens an SSE tracking stream for an order.
 *
 * Flow:
 *   1. Validate existence and access rules via getOrderForTracking (JSON errors before SSE headers).
 *   2. If already DELIVERED or CANCELLED, send snapshot (rider_location: null, eta: null) + end and close.
 *   3. Subscribe to Redis order:<id>:events BEFORE reading the authoritative snapshot.
 *   4. Send SSE headers and flush, start 15s heartbeat (no DB query).
 *   5. While an active order has a rider, subscribe to rider:<riderId>:location FIRST,
 *      then read the last known position from Redis. Location pings never query Postgres.
 *   6. Mark location stale after 60s without a ping; the next ping clears stale.
 *   7. On reconnect, re-read the order from Postgres and refresh rider location from Redis.
 *   8. Clean up timers and subscriptions on res 'close'.
 */
export async function streamOrderTracking({ req, res, user, orderId }) {
  if (shuttingDown) {
    throw AppError.serviceUnavailable('Server is shutting down', 'SERVER_SHUTTING_DOWN');
  }

  // 1. Reuse GET /api/orders/:id access rules before sending any SSE headers.
  const initialCheck = await getOrderForTracking({ user, orderId });

  if (shuttingDown) {
    throw AppError.serviceUnavailable('Server is shutting down', 'SERVER_SHUTTING_DOWN');
  }

  // 2. If already finished, emit snapshot + end and close without touching Redis pub/sub.
  if (TERMINAL_STATUSES.has(initialCheck.status)) {
    setSseHeadersAndFlush(res);
    endStreamWithSnapshot(res, initialCheck);
    return;
  }

  let closed = false;
  let unsubscribeOrder = null;
  let unsubscribeRider = null;
  let unsubscribeReconnect = null;
  let heartbeatTimer = null;
  let staleTimer = null;

  let snapshotSent = false;
  let lastSignature = null;
  let inFlight = false;
  let pendingRead = false;

  let currentOrder = initialCheck;
  let subscribedRiderId = null;
  let riderSubscribeGeneration = 0;
  let currentRiderLocation = null;
  let suppressLocationEmit = false;

  function clearStaleTimer() {
    if (staleTimer) {
      clearTimeout(staleTimer);
      staleTimer = null;
    }
  }

  function scheduleStaleTimer(recordedAt) {
    clearStaleTimer();
    const recordedMs = recordedAt ? new Date(recordedAt).getTime() : NaN;
    const delayMs = Number.isFinite(recordedMs)
      ? Math.max(0, recordedMs + STALE_AFTER_MS - Date.now())
      : STALE_AFTER_MS;

    staleTimer = setTimeout(() => {
      staleTimer = null;
      if (closed || !currentOrder || TERMINAL_STATUSES.has(currentOrder.status)) return;
      if (!currentRiderLocation || currentRiderLocation.stale) return;

      currentRiderLocation = { ...currentRiderLocation, stale: true };
      if (!snapshotSent || suppressLocationEmit) return;

      writeSseEvent(res, 'location', currentRiderLocation);
      writeSseEvent(res, 'eta', calculateEta({ order: currentOrder, riderLocation: currentRiderLocation }));
    }, delayMs);
    staleTimer.unref?.();
  }

  function detachRiderSubscription() {
    riderSubscribeGeneration += 1;
    subscribedRiderId = null;
    clearStaleTimer();
    currentRiderLocation = null;
    if (unsubscribeRider) {
      unsubscribeRider();
      unsubscribeRider = null;
    }
  }

  async function syncRiderSubscription(riderId) {
    if (!riderId) {
      detachRiderSubscription();
      return;
    }
    if (subscribedRiderId === riderId) {
      return;
    }

    detachRiderSubscription();
    const gen = riderSubscribeGeneration;
    subscribedRiderId = riderId;
    let pingReceivedDuringRead = false;

    const onRiderMessage = (rawMessage) => {
      if (closed || gen !== riderSubscribeGeneration || subscribedRiderId !== riderId) return;
      if (!currentOrder || TERMINAL_STATUSES.has(currentOrder.status)) return;
      if (currentOrder.rider_id !== riderId) return;

      const loc = parseRiderLocationMessage(riderId, rawMessage);
      if (!loc) return;

      pingReceivedDuringRead = true;
      currentRiderLocation = loc;
      scheduleStaleTimer(loc.recorded_at);

      if (snapshotSent && !suppressLocationEmit) {
        writeSseEvent(res, 'location', loc);
        writeSseEvent(res, 'eta', calculateEta({ order: currentOrder, riderLocation: loc }));
      }
    };

    let unsub;
    try {
      unsub = await subscribeRiderLocation(riderId, onRiderMessage);
    } catch (err) {
      if (gen === riderSubscribeGeneration) {
        subscribedRiderId = null;
      }
      console.error(`Failed to subscribe to rider location for ${riderId}:`, err.message);
      return;
    }

    if (closed || gen !== riderSubscribeGeneration) {
      unsub();
      return;
    }
    unsubscribeRider = unsub;

    // Read last known position strictly AFTER subscribing so concurrent pings are never lost.
    let lastLoc = null;
    try {
      lastLoc = await getRiderLocation(riderId);
    } catch (err) {
      console.error(`Failed to read last location for rider ${riderId}:`, err.message);
    }

    if (closed || gen !== riderSubscribeGeneration) return;
    if (!pingReceivedDuringRead && lastLoc) {
      currentRiderLocation = lastLoc;
      if (!lastLoc.stale) {
        scheduleStaleTimer(lastLoc.recorded_at);
      } else {
        clearStaleTimer();
      }
    }
  }

  async function refreshRiderLocationOnReconnect() {
    if (closed || !snapshotSent || !subscribedRiderId || !currentOrder) return;
    if (TERMINAL_STATUSES.has(currentOrder.status)) return;

    const riderId = subscribedRiderId;
    const gen = riderSubscribeGeneration;
    const prevSig = locationSignature(currentRiderLocation);

    let lastLoc = null;
    try {
      lastLoc = await getRiderLocation(riderId);
    } catch (err) {
      console.error(`Failed to refresh rider location on reconnect for ${riderId}:`, err.message);
      return;
    }

    if (closed || gen !== riderSubscribeGeneration || !lastLoc) return;
    if (locationSignature(lastLoc) === prevSig) return;

    // Avoid regressing to an older ping if a live message arrived during the Redis read.
    if (currentRiderLocation?.recorded_at && lastLoc.recorded_at) {
      if (new Date(lastLoc.recorded_at).getTime() < new Date(currentRiderLocation.recorded_at).getTime()) {
        return;
      }
    }

    currentRiderLocation = lastLoc;
    if (!lastLoc.stale) {
      scheduleStaleTimer(lastLoc.recorded_at);
    } else {
      clearStaleTimer();
    }

    writeSseEvent(res, 'location', lastLoc);
    writeSseEvent(res, 'eta', calculateEta({ order: currentOrder, riderLocation: lastLoc }));
  }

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

    detachRiderSubscription();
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

  function onReconnect() {
    if (closed) return;
    triggerRead();
    void refreshRiderLocationOnReconnect();
  }

  async function drainReads() {
    if (closed || inFlight) return;
    inFlight = true;

    try {
      while (!closed) {
        pendingRead = false;

        let order;
        try {
          order = await getOrderForTracking({ user, orderId });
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

        const previousRiderId = currentOrder?.rider_id ?? null;
        currentOrder = order;

        const payload = formatTrackingPayload(order);
        const signature = payloadSignature(payload);

        if (!snapshotSent) {
          if (TERMINAL_STATUSES.has(payload.status)) {
            snapshotSent = true;
            lastSignature = signature;
            detachRiderSubscription();
            endStreamWithSnapshot(res, order);
            cleanup();
            return;
          }

          if (order.rider_id) {
            suppressLocationEmit = true;
            await syncRiderSubscription(order.rider_id);
            suppressLocationEmit = false;
          }

          if (closed) return;

          snapshotSent = true;
          lastSignature = signature;

          writeSseEvent(res, 'snapshot', {
            ...payload,
            rider_location: currentRiderLocation,
            eta: calculateEta({ order: currentOrder, riderLocation: currentRiderLocation }),
          });
        } else if (signature !== lastSignature) {
          lastSignature = signature;

          if (TERMINAL_STATUSES.has(payload.status)) {
            detachRiderSubscription();
            writeSseEvent(res, 'status', payload);
            writeSseEvent(res, 'eta', null);
            writeSseEvent(res, 'end', { id: payload.id, status: payload.status });
            cleanup();
            if (!res.writableEnded && !res.destroyed) {
              res.end();
            }
            return;
          }

          const riderChanged = order.rider_id !== previousRiderId;
          if (riderChanged) {
            suppressLocationEmit = true;
            await syncRiderSubscription(order.rider_id);
            suppressLocationEmit = false;
          }

          if (closed) return;

          writeSseEvent(res, 'status', payload);
          if (riderChanged && currentRiderLocation) {
            writeSseEvent(res, 'location', currentRiderLocation);
          }
          writeSseEvent(res, 'eta', calculateEta({ order: currentOrder, riderLocation: currentRiderLocation }));
        }

        if (!pendingRead) break;
      }
    } finally {
      suppressLocationEmit = false;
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

  unsubscribeReconnect = onTrackingReconnect(onReconnect);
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
