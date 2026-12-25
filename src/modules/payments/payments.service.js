import { createHmac, timingSafeEqual } from 'node:crypto';
import { env } from '../../config/env.js';
import { pool } from '../../db/postgres.js';
import { AppError } from '../../shared/errors.js';
import { publishOrderChanged } from '../tracking/tracking.pubsub.js';

const MAX_SIGNATURE_AGE_SECONDS = 300;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;
const DIGITS_ONLY_RE = /^\d+$/;

function numericStringToPaise(str) {
  const [whole, frac = ''] = str.split('.');
  return BigInt(whole) * 100n + BigInt(frac.padEnd(2, '0'));
}

function amountToPaise(amount) {
  // amount is already validated as finite, >= 0, <= MAX_PAYMENT_AMOUNT, max 2 decimals.
  return numericStringToPaise(amount.toFixed(2));
}

function formatPaiseDecimal(paise) {
  const whole = paise / 100n;
  const cents = (paise % 100n).toString().padStart(2, '0');
  return `${whole}.${cents}`;
}

function parseSignatureHeader(headerValue) {
  if (typeof headerValue !== 'string' || headerValue.trim().length === 0) {
    return null;
  }

  let timestamp = null;
  let v1 = null;

  for (const part of headerValue.split(',')) {
    const trimmed = part.trim();
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) {
      return null;
    }
    const key = trimmed.slice(0, eqIdx).trim();
    const value = trimmed.slice(eqIdx + 1).trim();

    if (key === 't') {
      if (timestamp !== null || !DIGITS_ONLY_RE.test(value)) {
        return null;
      }
      timestamp = value;
    } else if (key === 'v1') {
      if (v1 !== null || !HEX_SHA256_RE.test(value)) {
        return null;
      }
      v1 = value;
    }
  }

  if (!timestamp || !v1) {
    return null;
  }

  return { timestamp, v1 };
}

export function verifyWebhookSignature({ rawBody, signatureHeader }) {
  const secret = env.PAYMENT_WEBHOOK_SECRET;
  if (!secret) {
    throw AppError.serviceUnavailable(
      'Payment webhook secret is not configured',
      'WEBHOOK_SECRET_NOT_CONFIGURED',
    );
  }

  if (!Buffer.isBuffer(rawBody)) {
    throw AppError.unauthorized('Invalid webhook signature', 'INVALID_SIGNATURE');
  }

  const parsed = parseSignatureHeader(signatureHeader);
  if (!parsed) {
    throw AppError.unauthorized('Missing or malformed webhook signature', 'INVALID_SIGNATURE');
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  const tsSeconds = Number(parsed.timestamp);
  if (!Number.isSafeInteger(tsSeconds) || Math.abs(nowSeconds - tsSeconds) > MAX_SIGNATURE_AGE_SECONDS) {
    throw AppError.unauthorized('Webhook signature timestamp outside allowed window', 'INVALID_SIGNATURE');
  }

  const hmac = createHmac('sha256', secret);
  hmac.update(`${parsed.timestamp}.`, 'utf8');
  hmac.update(rawBody);
  const expectedDigest = hmac.digest();
  const providedDigest = Buffer.from(parsed.v1, 'hex');

  if (
    expectedDigest.length !== providedDigest.length ||
    !timingSafeEqual(expectedDigest, providedDigest)
  ) {
    throw AppError.unauthorized('Invalid webhook signature', 'INVALID_SIGNATURE');
  }
}

export async function processPaymentSucceededWebhook({ event, rawPayload }) {
  const eventId = event.id;
  const orderId = event.data.order_id;
  const amountPaise = amountToPaise(event.data.amount);
  const amountDecimal = formatPaiseDecimal(amountPaise);

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // 1. Lock the order row so concurrent webhook deliveries for this order serialize cleanly.
    const orderRes = await client.query(
      `SELECT id, status, total, payment_status
       FROM orders
       WHERE id = $1
       FOR UPDATE`,
      [orderId],
    );

    if (orderRes.rowCount === 0) {
      throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
    }

    const order = orderRes.rows[0];

    // 2. Record the event idempotently before checking side effects.
    const insertedEvent = await client.query(
      `INSERT INTO payment_events (event_id, order_id, event_type, amount, payload)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING id`,
      [eventId, orderId, event.type, amountDecimal, JSON.stringify(rawPayload)],
    );

    if (insertedEvent.rowCount === 0) {
      throw AppError.conflict('Webhook event was already processed', 'DUPLICATE_EVENT');
    }

    // 3. Compare amounts strictly in integer paise; roll back on mismatch so event isn't consumed.
    const orderTotalPaise = numericStringToPaise(order.total);
    if (amountPaise !== orderTotalPaise) {
      throw AppError.badRequest(
        'Payment amount does not match order total',
        'AMOUNT_MISMATCH',
      );
    }

    // 4-6. Determine next payment_status without changing order status.
    let nextPaymentStatus = order.payment_status;
    if (order.payment_status === 'SUCCEEDED' || order.payment_status === 'REFUNDED') {
      nextPaymentStatus = order.payment_status;
    } else if (order.status === 'CANCELLED') {
      nextPaymentStatus = 'REFUNDED';
    } else if (order.payment_status === 'PENDING') {
      nextPaymentStatus = 'SUCCEEDED';
    }

    let orderChanged = false;
    if (nextPaymentStatus !== order.payment_status) {
      await client.query(
        `UPDATE orders
         SET payment_status = $1,
             updated_at = NOW()
         WHERE id = $2`,
        [nextPaymentStatus, orderId],
      );
      orderChanged = true;
    }

    await client.query('COMMIT');

    if (orderChanged) {
      await publishOrderChanged(orderId);
    }

    return {
      received: true,
      order_id: orderId,
      payment_status: nextPaymentStatus,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
