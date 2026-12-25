import { pool } from '../../db/postgres.js';
import { AppError } from '../../shared/errors.js';
import { publishOrderChanged } from '../tracking/tracking.pubsub.js';

export async function getPendingOffersForRider(riderId) {
  const { rows } = await pool.query(
    `SELECT id AS offer_id, order_id
     FROM offers
     WHERE rider_id = $1
       AND status = 'PENDING'
       AND expires_at > NOW()
     ORDER BY created_at ASC`,
    [riderId],
  );

  return rows;
}

function formatAcceptResponse(offerId, order) {
  return {
    offer_id: offerId,
    order: {
      id: order.id,
      status: order.status,
      total: Number(order.total),
    },
  };
}

/**
 * Accepts an offer for a rider in a single Postgres transaction.
 *
 * Lock order matches dispatchOrder and transitionOrderStatus:
 *   1. orders  (FOR UPDATE)
 *   2. offers  (FOR UPDATE)
 *   3. riders  (FOR UPDATE)
 *
 * Expiry is checked against database clock_timestamp() AFTER all locks are held so
 * a late accept always fails even if the delayed timeout job has not run yet.
 */
export async function acceptOffer({ riderId, offerId }) {
  // Unlocked lookup to obtain order_id so we can lock order -> offer -> rider without deadlocks.
  // Returns 404 identically whether the offer does not exist or belongs to another rider.
  const lookupRes = await pool.query(
    `SELECT order_id
     FROM offers
     WHERE id = $1
       AND rider_id = $2`,
    [offerId, riderId],
  );

  if (lookupRes.rowCount === 0) {
    throw AppError.notFound('Offer not found', 'OFFER_NOT_FOUND');
  }

  const orderId = lookupRes.rows[0].order_id;
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // 1. Lock order row
    const orderRes = await client.query(
      `SELECT id, status, total, rider_id
       FROM orders
       WHERE id = $1
       FOR UPDATE`,
      [orderId],
    );

    const order = orderRes.rows[0];
    if (!order) {
      throw AppError.notFound('Offer not found', 'OFFER_NOT_FOUND');
    }

    // 2. Lock offer row (scoped to this rider)
    const offerRes = await client.query(
      `SELECT id, order_id, rider_id, status, expires_at
       FROM offers
       WHERE id = $1
         AND rider_id = $2
       FOR UPDATE`,
      [offerId, riderId],
    );

    const offer = offerRes.rows[0];
    if (!offer) {
      throw AppError.notFound('Offer not found', 'OFFER_NOT_FOUND');
    }

    // Idempotent replay: already accepted by this rider -> return same 200 with no changes.
    if (offer.status === 'ACCEPTED') {
      await client.query('COMMIT');
      return formatAcceptResponse(offer.id, order);
    }

    if (offer.status === 'EXPIRED') {
      throw AppError.conflict('Offer has expired', 'OFFER_EXPIRED');
    }

    if (offer.status !== 'PENDING') {
      throw AppError.conflict('Offer is no longer available', 'OFFER_UNAVAILABLE');
    }

    // 3. Lock rider row
    const riderRes = await client.query(
      `SELECT id, capacity, active_load
       FROM riders
       WHERE id = $1
       FOR UPDATE`,
      [riderId],
    );

    const rider = riderRes.rows[0];
    if (!rider) {
      throw AppError.notFound('Rider not found', 'RIDER_NOT_FOUND');
    }

    // Check expiry against database clock_timestamp() AFTER all locks are held.
    const clockRes = await client.query(
      'SELECT ($1::timestamptz <= clock_timestamp()) AS is_expired',
      [offer.expires_at],
    );
    if (clockRes.rows[0].is_expired) {
      throw AppError.conflict('Offer has expired', 'OFFER_EXPIRED');
    }

    if (order.status !== 'READY' || order.rider_id !== null) {
      throw AppError.conflict('Order is no longer available for acceptance', 'ORDER_UNAVAILABLE');
    }

    if (rider.active_load >= rider.capacity) {
      throw AppError.conflict('Rider is already at carrying capacity', 'RIDER_AT_CAPACITY');
    }

    await client.query(
      `UPDATE offers
       SET status = 'ACCEPTED',
           responded_at = clock_timestamp()
       WHERE id = $1`,
      [offer.id],
    );

    const updatedOrderRes = await client.query(
      `UPDATE orders
       SET rider_id = $1,
           updated_at = clock_timestamp()
       WHERE id = $2
       RETURNING id, status, total`,
      [rider.id, order.id],
    );

    await client.query(
      `UPDATE riders
       SET active_load = active_load + 1,
           updated_at = clock_timestamp()
       WHERE id = $1`,
      [rider.id],
    );

    await client.query('COMMIT');
    await publishOrderChanged(order.id);
    return formatAcceptResponse(offer.id, updatedOrderRes.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') {
      throw AppError.conflict('Order is no longer available for acceptance', 'ORDER_UNAVAILABLE');
    }
    throw err;
  } finally {
    client.release();
  }
}
