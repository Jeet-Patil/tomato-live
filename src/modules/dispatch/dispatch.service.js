import { pool } from '../../db/postgres.js';
import { findNearbyOnlineRiders } from '../riders/riderLocation.store.js';
import {
  enqueueDispatchJob,
  hasScheduledRetryJob,
  scheduleOfferTimeout,
} from './queue.js';

export const DISPATCH_RADIUS_KM = 5;
export const OFFER_TTL_SECONDS = 30;
export const OFFER_TTL_MS = OFFER_TTL_SECONDS * 1_000;
export const REOFFER_COOLDOWN_SECONDS = 10;
export const RETRY_DELAY_SHORT_MS = 5_000;
export const RETRY_DELAY_LONG_MS = 30_000;
export const WAIT_THRESHOLD_LONG_RETRY_MS = 5 * 60_000;
export const MAX_DISPATCH_WAIT_SECONDS = 60 * 60;
export const MAX_DISPATCH_WAIT_MS = MAX_DISPATCH_WAIT_SECONDS * 1_000;
export const EARLY_TIMER_BUFFER_MS = 100;
const LOCK_CONTENTION_RETRY_MIN_MS = 200;
const LOCK_CONTENTION_RETRY_MAX_MS = 450;
const RECOVERY_BATCH_LIMIT = 200;

function orderWaitingMs(order) {
  const waitingSince = order.ready_at ?? order.created_at;
  const dbNowMs = new Date(order.db_now).getTime();
  return dbNowMs - new Date(waitingSince).getTime();
}

function computeRetryDelayMs(order) {
  return orderWaitingMs(order) >= WAIT_THRESHOLD_LONG_RETRY_MS
    ? RETRY_DELAY_LONG_MS
    : RETRY_DELAY_SHORT_MS;
}

function lockContentionRetryMs() {
  return (
    LOCK_CONTENTION_RETRY_MIN_MS +
    Math.floor(Math.random() * (LOCK_CONTENTION_RETRY_MAX_MS - LOCK_CONTENTION_RETRY_MIN_MS + 1))
  );
}

/**
 * Attempts to create a single PENDING offer for a READY, unassigned order.
 *
 * All Postgres reads/locks/writes run inside one transaction:
 * - Lock order row (`FOR UPDATE OF o`).
 * - Expire any overdue PENDING offer first.
 * - Do nothing if the order is not READY, already has a rider, or has an unexpired PENDING offer.
 * - Query online riders within 5 km via Redis GEO.
 * - Exclude riders in the 10s cooldown after an expired offer for this order.
 * - Prefer riders offered this order the fewest times, then nearest.
 * - For each candidate, lock the rider row (`FOR UPDATE SKIP LOCKED`) and only then
 *   count their unexpired PENDING offers in a separate statement.
 * - Insert a PENDING offer with expires_at = NOW() + 30 seconds.
 */
export async function dispatchOrder(orderId) {
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const orderRes = await client.query(
      `SELECT o.id,
              o.status,
              o.rider_id,
              o.ready_at,
              o.created_at,
              r.lat AS restaurant_lat,
              r.lng AS restaurant_lng,
              NOW() AS db_now
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.id = $1
       FOR UPDATE OF o`,
      [orderId],
    );

    const order = orderRes.rows[0];
    if (!order) {
      await client.query('COMMIT');
      return { action: 'noop', reason: 'ORDER_NOT_FOUND', orderId };
    }

    if (order.status !== 'READY' || order.rider_id !== null) {
      await client.query('COMMIT');
      return { action: 'noop', reason: 'ORDER_NOT_DISPATCHABLE', orderId };
    }

    // Expire overdue PENDING offers first so the partial unique index frees the slot.
    await client.query(
      `UPDATE offers
       SET status = 'EXPIRED',
           responded_at = NOW()
       WHERE order_id = $1
         AND status = 'PENDING'
         AND expires_at <= NOW()`,
      [orderId],
    );

    const activeOfferRes = await client.query(
      `SELECT id,
              rider_id,
              GREATEST(CEIL(EXTRACT(EPOCH FROM (expires_at - NOW())) * 1000), 100)::bigint AS remaining_ms
       FROM offers
       WHERE order_id = $1
         AND status = 'PENDING'
       LIMIT 1`,
      [orderId],
    );

    if (activeOfferRes.rowCount > 0) {
      const existing = activeOfferRes.rows[0];
      await client.query('COMMIT');
      return {
        action: 'already_offered',
        orderId,
        offerId: existing.id,
        riderId: existing.rider_id,
        remainingMs: Number(existing.remaining_ms),
      };
    }

    // Stop offering/retrying orders that have been READY for more than 1 hour.
    if (orderWaitingMs(order) > MAX_DISPATCH_WAIT_MS) {
      await client.query('COMMIT');
      return { action: 'noop', reason: 'DISPATCH_WINDOW_EXPIRED', orderId };
    }

    const nearbyRiders = await findNearbyOnlineRiders({
      lat: order.restaurant_lat,
      lng: order.restaurant_lng,
      radiusKm: DISPATCH_RADIUS_KM,
    });

    if (nearbyRiders.length === 0) {
      await client.query('COMMIT');
      return {
        action: 'retry',
        orderId,
        delayMs: computeRetryDelayMs(order),
        shortenDelay: false,
        reason: 'NO_ONLINE_RIDERS',
      };
    }

    const candidateIds = nearbyRiders.map((r) => r.riderId);
    const historyRes = await client.query(
      `SELECT rider_id,
              COUNT(*)::int AS offer_count,
              BOOL_OR(
                status = 'EXPIRED'
                AND expires_at > NOW() - ($3::integer * INTERVAL '1 second')
              ) AS in_cooldown
       FROM offers
       WHERE order_id = $1
         AND rider_id = ANY($2::uuid[])
       GROUP BY rider_id`,
      [orderId, candidateIds, REOFFER_COOLDOWN_SECONDS],
    );

    const historyByRider = new Map();
    for (const row of historyRes.rows) {
      historyByRider.set(row.rider_id, {
        offerCount: row.offer_count,
        inCooldown: row.in_cooldown,
      });
    }

    const rankedCandidates = nearbyRiders
      .map((rider, index) => {
        const history = historyByRider.get(rider.riderId);
        return {
          ...rider,
          index,
          offerCount: history?.offerCount ?? 0,
          inCooldown: history?.inCooldown ?? false,
        };
      })
      .filter((c) => !c.inCooldown)
      .sort((a, b) => {
        if (a.offerCount !== b.offerCount) return a.offerCount - b.offerCount;
        if (a.distanceKm !== b.distanceKm) return a.distanceKm - b.distanceKm;
        return a.index - b.index;
      });

    if (rankedCandidates.length === 0) {
      await client.query('COMMIT');
      return {
        action: 'retry',
        orderId,
        delayMs: computeRetryDelayMs(order),
        shortenDelay: false,
        reason: 'ALL_CANDIDATES_IN_COOLDOWN',
      };
    }

    let selectedRider = null;
    const unlockedOrFullIds = [];

    for (const candidate of rankedCandidates) {
      // Lock the rider row first with SKIP LOCKED to avoid blocking or deadlocking.
      const riderLockRes = await client.query(
        `SELECT id, capacity, active_load
         FROM riders
         WHERE id = $1
           AND active_load < capacity
         FOR UPDATE SKIP LOCKED`,
        [candidate.riderId],
      );

      if (riderLockRes.rowCount === 0) {
        unlockedOrFullIds.push(candidate.riderId);
        continue;
      }

      const rider = riderLockRes.rows[0];

      // Separate statement AFTER acquiring the rider lock so READ COMMITTED takes a
      // fresh snapshot reflecting any concurrent offers just committed for this rider.
      const pendingRes = await client.query(
        `SELECT COUNT(*)::int AS pending_count
         FROM offers
         WHERE rider_id = $1
           AND status = 'PENDING'
           AND expires_at > NOW()`,
        [rider.id],
      );

      const pendingCount = pendingRes.rows[0].pending_count;
      if (rider.active_load + pendingCount < rider.capacity) {
        selectedRider = rider;
        break;
      }
    }

    if (!selectedRider) {
      let hasPotentiallyEligibleLockedRider = false;
      if (unlockedOrFullIds.length > 0) {
        const checkRes = await client.query(
          `SELECT 1
           FROM riders r
           WHERE r.id = ANY($1::uuid[])
             AND r.active_load + (
               SELECT COUNT(*)::int
               FROM offers f
               WHERE f.rider_id = r.id
                 AND f.status = 'PENDING'
                 AND f.expires_at > NOW()
             ) < r.capacity
           LIMIT 1`,
          [unlockedOrFullIds],
        );
        hasPotentiallyEligibleLockedRider = checkRes.rowCount > 0;
      }

      await client.query('COMMIT');
      return {
        action: 'retry',
        orderId,
        delayMs: hasPotentiallyEligibleLockedRider
          ? lockContentionRetryMs()
          : computeRetryDelayMs(order),
        shortenDelay: hasPotentiallyEligibleLockedRider,
        reason: hasPotentiallyEligibleLockedRider
          ? 'CANDIDATES_TEMPORARILY_LOCKED'
          : 'NO_ELIGIBLE_RIDERS',
      };
    }

    const offerRes = await client.query(
      `INSERT INTO offers (order_id, rider_id, status, expires_at)
       VALUES ($1, $2, 'PENDING', NOW() + ($3::integer * INTERVAL '1 second'))
       RETURNING id, order_id, rider_id, expires_at`,
      [orderId, selectedRider.id, OFFER_TTL_SECONDS],
    );

    const offer = offerRes.rows[0];
    await client.query('COMMIT');

    return {
      action: 'offered',
      orderId: offer.order_id,
      offerId: offer.id,
      riderId: offer.rider_id,
      expiresAt: offer.expires_at,
      delayMs: OFFER_TTL_MS + EARLY_TIMER_BUFFER_MS,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Marks a PENDING offer EXPIRED only if it is still PENDING and overdue (expires_at <= NOW()).
 * If the timer fired slightly early, returns the remaining milliseconds so the worker can
 * re-delay the job without expiring the offer prematurely.
 */
export async function expireOfferIfOverdue(offerId) {
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const res = await client.query(
      `SELECT id,
              order_id,
              status,
              (expires_at <= NOW()) AS is_overdue,
              CEIL(EXTRACT(EPOCH FROM (expires_at - NOW())) * 1000)::bigint AS remaining_ms
       FROM offers
       WHERE id = $1
       FOR UPDATE`,
      [offerId],
    );

    const offer = res.rows[0];
    if (!offer) {
      await client.query('COMMIT');
      return { action: 'noop', reason: 'OFFER_NOT_FOUND', offerId };
    }

    if (offer.status !== 'PENDING') {
      await client.query('COMMIT');
      return { action: 'noop', reason: 'OFFER_NOT_PENDING', offerId, orderId: offer.order_id };
    }

    if (!offer.is_overdue) {
      await client.query('COMMIT');
      return {
        action: 'early',
        offerId: offer.id,
        orderId: offer.order_id,
        remainingMs: Math.max(Number(offer.remaining_ms) + EARLY_TIMER_BUFFER_MS, 100),
      };
    }

    await client.query(
      `UPDATE offers
       SET status = 'EXPIRED',
           responded_at = NOW()
       WHERE id = $1
         AND status = 'PENDING'
         AND expires_at <= NOW()`,
      [offerId],
    );

    await client.query('COMMIT');
    return { action: 'expired', offerId: offer.id, orderId: offer.order_id };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Re-queues overdue PENDING offers and READY unassigned orders that have no PENDING offer
 * and have been READY for at most 1 hour.
 * Returns `hasWaiting` so the worker runs a repeating sweep ONLY while work is waiting
 * (orders READY for >1 hour do not keep sweeps or Postgres polling alive).
 */
export async function recoverPendingDispatch({ isStartup = false } = {}) {
  const [overdueRes, readyRes, waitingRes] = await Promise.all([
    pool.query(
      `SELECT id, order_id
       FROM offers
       WHERE status = 'PENDING'
         AND expires_at <= NOW()
       ORDER BY expires_at ASC
       LIMIT $1`,
      [RECOVERY_BATCH_LIMIT],
    ),
    pool.query(
      `SELECT o.id
       FROM orders o
       WHERE o.status = 'READY'
         AND o.rider_id IS NULL
         AND COALESCE(o.ready_at, o.created_at) >= NOW() - ($2::integer * INTERVAL '1 second')
         AND NOT EXISTS (
           SELECT 1
           FROM offers f
           WHERE f.order_id = o.id
             AND f.status = 'PENDING'
         )
       ORDER BY o.ready_at ASC NULLS LAST, o.created_at ASC
       LIMIT $1`,
      [RECOVERY_BATCH_LIMIT, MAX_DISPATCH_WAIT_SECONDS],
    ),
    pool.query(
      `SELECT (
         EXISTS (
           SELECT 1
           FROM orders
           WHERE status = 'READY'
             AND rider_id IS NULL
             AND COALESCE(ready_at, created_at) >= NOW() - ($1::integer * INTERVAL '1 second')
         )
         OR EXISTS (
           SELECT 1
           FROM offers
           WHERE status = 'PENDING'
         )
       ) AS has_waiting`,
      [MAX_DISPATCH_WAIT_SECONDS],
    ),
  ]);

  let hadFailure = false;

  for (const offer of overdueRes.rows) {
    const ok = await scheduleOfferTimeout(offer.id, offer.order_id, 0);
    if (!ok) hadFailure = true;
  }

  let queuedReadyOrders = 0;
  for (const order of readyRes.rows) {
    // Periodic sweeps respect an existing retry job (5s -> 30s cadence); startup always dispatches now.
    if (!isStartup && (await hasScheduledRetryJob(order.id))) {
      continue;
    }
    const ok = await enqueueDispatchJob(order.id);
    if (ok) {
      queuedReadyOrders += 1;
    } else {
      hadFailure = true;
    }
  }

  const hasWaiting =
    waitingRes.rows[0]?.has_waiting === true ||
    overdueRes.rowCount > 0 ||
    readyRes.rowCount > 0;

  return {
    overdueOffers: overdueRes.rowCount ?? 0,
    readyOrders: queuedReadyOrders,
    hasWaiting,
    hadFailure,
  };
}
