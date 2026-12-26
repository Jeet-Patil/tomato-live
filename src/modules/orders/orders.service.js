import { createHash } from 'node:crypto';
import { pool } from '../../db/postgres.js';
import { AppError } from '../../shared/errors.js';
import { enqueueDispatchJob } from '../dispatch/queue.js';
import { publishOrderChanged } from '../tracking/tracking.pubsub.js';
import { MAX_ORDER_TOTAL_PAISE } from './orders.schemas.js';

// Allowed state transitions and which roles (already authorized for the order) may perform them.
const ALLOWED_TRANSITIONS = {
  PLACED: {
    ACCEPTED: ['restaurant', 'admin'],
    CANCELLED: ['customer', 'restaurant', 'admin'],
  },
  ACCEPTED: {
    READY: ['restaurant', 'admin'],
    CANCELLED: ['restaurant', 'admin'],
  },
  READY: {
    PICKED_UP: ['rider', 'admin'],
    CANCELLED: ['admin'],
  },
  PICKED_UP: {
    DELIVERED: ['rider', 'admin'],
  },
  DELIVERED: {},
  CANCELLED: {},
};

const LIFECYCLE_TIMESTAMP_COLUMNS = {
  ACCEPTED: 'accepted_at',
  READY: 'ready_at',
  PICKED_UP: 'picked_up_at',
  DELIVERED: 'delivered_at',
  CANCELLED: 'cancelled_at',
};

const ORDER_SELECT_COLUMNS = `
  id,
  status,
  total,
  payment_status,
  customer_id,
  restaurant_id,
  rider_id,
  items,
  delivery_lat,
  delivery_lng,
  created_at,
  updated_at
`;

function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  const entries = keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`);
  return `{${entries.join(',')}}`;
}

function hashRequestBody(body) {
  return createHash('sha256').update(stableStringify(body)).digest('hex');
}

function priceToPaise(price) {
  // price is already validated as finite, >= 0, <= MAX_ITEM_PRICE, with at most 2 decimals.
  const [whole, frac = ''] = price.toFixed(2).split('.');
  return BigInt(whole) * 100n + BigInt(frac.padEnd(2, '0'));
}

function calculateTotalPaise(items) {
  let totalPaise = 0n;
  for (const item of items) {
    totalPaise += priceToPaise(item.price) * BigInt(item.quantity);
  }
  if (totalPaise > MAX_ORDER_TOTAL_PAISE) {
    throw AppError.badRequest(
      'Order total exceeds maximum allowed amount',
      'ORDER_TOTAL_OVERFLOW',
    );
  }
  return totalPaise;
}

function formatPaiseDecimal(totalPaise) {
  const whole = totalPaise / 100n;
  const cents = (totalPaise % 100n).toString().padStart(2, '0');
  return `${whole}.${cents}`;
}

function formatOrderRow(row) {
  return {
    id: row.id,
    status: row.status,
    total: Number(row.total),
    payment_status: row.payment_status,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    items: row.items,
    delivery_location: {
      lat: row.delivery_lat,
      lng: row.delivery_lng,
    },
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function canAccessOrder(user, order) {
  if (user.role === 'admin') return true;
  if (user.role === 'customer') return user.id === order.customer_id;
  if (user.role === 'restaurant') {
    return Boolean(user.restaurant_id) && user.restaurant_id === order.restaurant_id;
  }
  if (user.role === 'rider') {
    return Boolean(user.rider_id) && order.rider_id !== null && user.rider_id === order.rider_id;
  }
  return false;
}

export async function createOrder({ user, idempotencyKey, payload }) {
  const totalPaise = calculateTotalPaise(payload.items);
  const totalDecimal = formatPaiseDecimal(totalPaise);
  const requestHash = hashRequestBody(payload);

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Acquire the idempotency slot atomically. Concurrent identical keys block here
    // until the winning transaction commits (returning saved response) or rolls back (freeing key).
    const insertedKey = await client.query(
      `INSERT INTO idempotency_keys (user_id, key, request_hash)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, key) DO NOTHING
       RETURNING id`,
      [user.id, idempotencyKey, requestHash],
    );

    if (insertedKey.rowCount === 0) {
      const existingRes = await client.query(
        `SELECT request_hash, status_code, response_body
         FROM idempotency_keys
         WHERE user_id = $1 AND key = $2`,
        [user.id, idempotencyKey],
      );

      const existing = existingRes.rows[0];
      if (!existing) {
        throw AppError.conflict('Idempotency key conflict; please retry', 'IDEMPOTENCY_CONFLICT');
      }

      if (existing.request_hash !== requestHash) {
        throw AppError.conflict(
          'Idempotency key was already used with a different request body',
          'IDEMPOTENCY_KEY_REUSED',
        );
      }

      if (existing.status_code === null || existing.response_body === null) {
        throw AppError.conflict(
          'Request with this idempotency key is still in progress',
          'IDEMPOTENCY_IN_PROGRESS',
        );
      }

      await client.query('COMMIT');
      return {
        statusCode: existing.status_code,
        body: existing.response_body,
      };
    }

    const idempotencyKeyId = insertedKey.rows[0].id;

    const restaurantRes = await client.query(
      'SELECT id FROM restaurants WHERE id = $1',
      [payload.restaurant_id],
    );

    if (restaurantRes.rowCount === 0) {
      throw AppError.notFound('Restaurant not found', 'RESTAURANT_NOT_FOUND');
    }

    const orderRes = await client.query(
      `INSERT INTO orders (
         customer_id,
         restaurant_id,
         rider_id,
         status,
         total,
         payment_status,
         delivery_lat,
         delivery_lng,
         items
       )
       VALUES ($1, $2, NULL, 'PLACED', $3, 'PENDING', $4, $5, $6::jsonb)
       RETURNING ${ORDER_SELECT_COLUMNS}`,
      [
        user.id,
        payload.restaurant_id,
        totalDecimal,
        payload.delivery_location.lat,
        payload.delivery_location.lng,
        JSON.stringify(payload.items),
      ],
    );

    const order = formatOrderRow(orderRes.rows[0]);

    await client.query(
      `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, metadata)
       VALUES ($1, NULL, 'PLACED', $2, $3, $4::jsonb)`,
      [
        order.id,
        user.id,
        user.role,
        JSON.stringify({
          restaurant_id: order.restaurant_id,
          total: order.total,
          item_count: payload.items.length,
        }),
      ],
    );

    const statusCode = 201;

    await client.query(
      `UPDATE idempotency_keys
       SET status_code = $1, response_body = $2::jsonb
       WHERE id = $3`,
      [statusCode, JSON.stringify(order), idempotencyKeyId],
    );

    await client.query('COMMIT');
    return { statusCode, body: order };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function getOrderById({ user, orderId }) {
  const { rows } = await pool.query(
    `SELECT ${ORDER_SELECT_COLUMNS}
     FROM orders
     WHERE id = $1`,
    [orderId],
  );

  const row = rows[0];
  if (!row) {
    throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
  }

  if (!canAccessOrder(user, row)) {
    throw AppError.forbidden('You do not have permission to view this order', 'FORBIDDEN');
  }

  return formatOrderRow(row);
}

/**
 * Loads order state plus restaurant coordinates and accepted_at in a single query
 * for SSE tracking and ETA calculation. Reuses GET /api/orders/:id access rules
 * without changing the public GET /api/orders/:id JSON shape.
 */
export async function getOrderForTracking({ user, orderId }) {
  const { rows } = await pool.query(
    `SELECT o.id,
            o.status,
            o.total,
            o.payment_status,
            o.customer_id,
            o.restaurant_id,
            o.rider_id,
            o.delivery_lat,
            o.delivery_lng,
            o.accepted_at,
            o.created_at,
            o.updated_at,
            r.lat AS restaurant_lat,
            r.lng AS restaurant_lng
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId],
  );

  const row = rows[0];
  if (!row) {
    throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
  }

  if (!canAccessOrder(user, row)) {
    throw AppError.forbidden('You do not have permission to view this order', 'FORBIDDEN');
  }

  return {
    id: row.id,
    status: row.status,
    total: Number(row.total),
    payment_status: row.payment_status,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    delivery_location: {
      lat: row.delivery_lat,
      lng: row.delivery_lng,
    },
    restaurant_location: {
      lat: row.restaurant_lat,
      lng: row.restaurant_lng,
    },
    accepted_at: row.accepted_at,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export async function transitionOrderStatus({ user, orderId, targetStatus, reason }) {
  const client = await pool.connect();
  let updatedOrder = null;

  try {
    await client.query('BEGIN');

    const { rows } = await client.query(
      `SELECT ${ORDER_SELECT_COLUMNS}
       FROM orders
       WHERE id = $1
       FOR UPDATE`,
      [orderId],
    );

    const order = rows[0];
    if (!order) {
      throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
    }

    if (!canAccessOrder(user, order)) {
      throw AppError.forbidden('You do not have permission to update this order', 'FORBIDDEN');
    }

    const allowedRoles = ALLOWED_TRANSITIONS[order.status]?.[targetStatus];
    if (!allowedRoles) {
      throw AppError.conflict(
        `Cannot transition order from ${order.status} to ${targetStatus}`,
        'ILLEGAL_TRANSITION',
      );
    }

    if (!allowedRoles.includes(user.role)) {
      throw AppError.forbidden(
        `Role ${user.role} is not allowed to transition order from ${order.status} to ${targetStatus}`,
        'FORBIDDEN',
      );
    }

    if (
      order.status === 'PLACED' &&
      targetStatus === 'ACCEPTED' &&
      order.payment_status !== 'SUCCEEDED'
    ) {
      throw AppError.conflict(
        'Order cannot be accepted before payment succeeds',
        'PAYMENT_REQUIRED',
      );
    }

    if (order.status === 'READY' && targetStatus === 'PICKED_UP' && !order.rider_id) {
      throw AppError.conflict(
        'Cannot mark order PICKED_UP without an assigned rider',
        'ILLEGAL_TRANSITION',
      );
    }

    const timestampColumn = LIFECYCLE_TIMESTAMP_COLUMNS[targetStatus];
    const shouldRefund = targetStatus === 'CANCELLED' && order.payment_status === 'SUCCEEDED';
    const nextPaymentStatus = shouldRefund ? 'REFUNDED' : order.payment_status;

    const updateRes = await client.query(
      `UPDATE orders
       SET status = $1,
           payment_status = $2,
           ${timestampColumn} = NOW(),
           updated_at = NOW()
       WHERE id = $3
       RETURNING ${ORDER_SELECT_COLUMNS}`,
      [targetStatus, nextPaymentStatus, orderId],
    );

    updatedOrder = formatOrderRow(updateRes.rows[0]);

    // Lock order -> offer -> rider to match dispatchOrder and acceptOffer lock ordering.
    let expiredOffersCount = 0;
    if (targetStatus === 'CANCELLED') {
      const expireRes = await client.query(
        `UPDATE offers
         SET status = 'EXPIRED',
             responded_at = NOW()
         WHERE order_id = $1
           AND status = 'PENDING'`,
        [orderId],
      );
      expiredOffersCount = expireRes.rowCount ?? 0;
    }

    const releaseRiderLoad =
      (targetStatus === 'DELIVERED' || targetStatus === 'CANCELLED') && order.rider_id !== null;

    if (releaseRiderLoad) {
      await client.query(
        `UPDATE riders
         SET active_load = GREATEST(active_load - 1, 0),
             updated_at = NOW()
         WHERE id = $1`,
        [order.rider_id],
      );
    }

    const metadata = {};
    if (reason !== undefined) {
      metadata.reason = reason;
    }
    if (shouldRefund) {
      metadata.payment_status_changed_to = 'REFUNDED';
    }
    if (releaseRiderLoad) {
      metadata.rider_load_released = true;
    }
    if (expiredOffersCount > 0) {
      metadata.expired_offers_count = expiredOffersCount;
    }

    await client.query(
      `INSERT INTO order_events (order_id, from_status, to_status, actor_id, actor_role, metadata)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [orderId, order.status, targetStatus, user.id, user.role, JSON.stringify(metadata)],
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  // Publish order change and (for READY) enqueue dispatch strictly AFTER commit
  // so subscribers/workers never see uncommitted rows and Redis outages never roll back or fail the request.
  if (targetStatus === 'READY') {
    await Promise.all([
      publishOrderChanged(updatedOrder.id),
      enqueueDispatchJob(updatedOrder.id),
    ]);
  } else {
    await publishOrderChanged(updatedOrder.id);
  }

  return updatedOrder;
}
