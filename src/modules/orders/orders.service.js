import { createHash } from 'node:crypto';
import { pool } from '../../db/postgres.js';
import { AppError } from '../../shared/errors.js';
import { MAX_ORDER_TOTAL_PAISE } from './orders.schemas.js';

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

function canAccessOrder(user, order) {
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
