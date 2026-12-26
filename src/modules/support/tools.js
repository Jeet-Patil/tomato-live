import { z } from 'zod';
import { pool } from '../../db/postgres.js';
import { AppError } from '../../shared/errors.js';
import { canAccessOrder } from '../orders/orders.service.js';
import { getRiderLocation } from '../riders/riderLocation.store.js';
import { calculateEta } from '../tracking/eta.js';
import {
  classifyDelay,
  isLiveRiderLocation,
  TERMINAL_STATUSES,
} from './delayReasons.js';

const orderIdSchema = z.uuid('Invalid order ID');

function toIso(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function assertAuthenticatedUser(user) {
  if (!user || typeof user !== 'object' || !user.id || !user.role) {
    throw AppError.unauthorized('Authentication required', 'UNAUTHORIZED');
  }
}

function assertValidOrderId(orderId) {
  const parsed = orderIdSchema.safeParse(orderId);
  if (!parsed.success) {
    throw AppError.badRequest('Invalid order ID', 'VALIDATION_ERROR');
  }
  return parsed.data;
}

/**
 * Loads order details (including restaurant coords and latest payment.succeeded timestamp)
 * and enforces the exact same ownership/access rules and errors as GET /api/orders/:id.
 */
export async function loadOrderForSupport(orderId, authenticatedUser) {
  assertAuthenticatedUser(authenticatedUser);
  const validOrderId = assertValidOrderId(orderId);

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
            o.ready_at,
            o.picked_up_at,
            o.delivered_at,
            o.cancelled_at,
            o.created_at,
            o.updated_at,
            r.name AS restaurant_name,
            r.lat AS restaurant_lat,
            r.lng AS restaurant_lng,
            (
              SELECT MAX(pe.processed_at)
              FROM payment_events pe
              WHERE pe.order_id = o.id
                AND pe.event_type = 'payment.succeeded'
            ) AS paid_at
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1`,
    [validOrderId],
  );

  const row = rows[0];
  if (!row) {
    throw AppError.notFound('Order not found', 'ORDER_NOT_FOUND');
  }

  if (!canAccessOrder(authenticatedUser, row)) {
    throw AppError.forbidden('You do not have permission to view this order', 'FORBIDDEN');
  }

  return {
    id: row.id,
    status: row.status,
    total: Number(row.total),
    payment_status: row.payment_status,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    restaurant_name: row.restaurant_name,
    rider_id: row.rider_id,
    delivery_location: {
      lat: row.delivery_lat,
      lng: row.delivery_lng,
    },
    restaurant_location: {
      lat: row.restaurant_lat,
      lng: row.restaurant_lng,
    },
    created_at: toIso(row.created_at),
    paid_at: toIso(row.paid_at),
    accepted_at: toIso(row.accepted_at),
    ready_at: toIso(row.ready_at),
    picked_up_at: toIso(row.picked_up_at),
    delivered_at: toIso(row.delivered_at),
    cancelled_at: toIso(row.cancelled_at),
    updated_at: toIso(row.updated_at),
  };
}

export async function fetchOrderTimelineRows(orderId) {
  const { rows } = await pool.query(
    `SELECT from_status, to_status, actor_role, metadata, created_at
     FROM order_events
     WHERE order_id = $1
     ORDER BY created_at ASC, id ASC`,
    [orderId],
  );

  return rows.map((row) => ({
    from_status: row.from_status,
    to_status: row.to_status,
    actor_role: row.actor_role,
    reason: typeof row.metadata?.reason === 'string' ? row.metadata.reason : null,
    payment_status_changed_to:
      typeof row.metadata?.payment_status_changed_to === 'string'
        ? row.metadata.payment_status_changed_to
        : null,
    created_at: toIso(row.created_at),
  }));
}

/**
 * Reads rider location from Redis without failing the request if Redis is unreachable.
 */
export async function fetchRiderLocationSafe(order) {
  if (!order.rider_id || TERMINAL_STATUSES.has(order.status)) {
    return {
      riderLocation: null,
      redisAvailable: true,
    };
  }

  try {
    const riderLocation = await getRiderLocation(order.rider_id);
    return {
      riderLocation,
      redisAvailable: true,
    };
  } catch (err) {
    console.error(`Support failed to read rider location for ${order.rider_id}:`, err.message);
    return {
      riderLocation: null,
      redisAvailable: false,
    };
  }
}

export function formatOrderStatusFact(order) {
  return {
    order_id: order.id,
    status: order.status,
    payment_status: order.payment_status,
    total: order.total,
    restaurant_name: order.restaurant_name,
    rider_assigned: Boolean(order.rider_id),
    created_at: order.created_at,
    paid_at: order.paid_at,
    accepted_at: order.accepted_at,
    ready_at: order.ready_at,
    picked_up_at: order.picked_up_at,
    delivered_at: order.delivered_at,
    cancelled_at: order.cancelled_at,
    updated_at: order.updated_at,
  };
}

export function formatRiderEtaFact(order, riderLocation, redisAvailable, now = Date.now()) {
  const eta = calculateEta({ order, riderLocation, now });
  const riderAssigned = Boolean(order.rider_id);
  const riderLocationAvailable = riderAssigned
    ? redisAvailable && isLiveRiderLocation(riderLocation)
    : null;

  return {
    order_id: order.id,
    status: order.status,
    rider_assigned: riderAssigned,
    redis_available: redisAvailable,
    rider_location_available: riderLocationAvailable,
    rider_location: riderLocation
      ? {
          lat: riderLocation.lat,
          lng: riderLocation.lng,
          recorded_at: riderLocation.recorded_at,
          stale: riderLocation.stale,
        }
      : null,
    eta,
  };
}

export async function getOrderStatus(orderId, authenticatedUser) {
  const order = await loadOrderForSupport(orderId, authenticatedUser);
  return formatOrderStatusFact(order);
}

export async function getOrderTimeline(orderId, authenticatedUser) {
  const order = await loadOrderForSupport(orderId, authenticatedUser);
  const events = await fetchOrderTimelineRows(order.id);
  return {
    order_id: order.id,
    events,
  };
}

export async function getRiderEta(orderId, authenticatedUser) {
  const order = await loadOrderForSupport(orderId, authenticatedUser);
  const { riderLocation, redisAvailable } = await fetchRiderLocationSafe(order);
  return formatRiderEtaFact(order, riderLocation, redisAvailable);
}

export async function getDelayReason(orderId, authenticatedUser) {
  const order = await loadOrderForSupport(orderId, authenticatedUser);
  const { riderLocation, redisAvailable } = await fetchRiderLocationSafe(order);
  const delay = classifyDelay({ order, riderLocation, redisAvailable });
  const riderAssigned = Boolean(order.rider_id);
  return {
    order_id: order.id,
    status: order.status,
    delayed: delay.delayed,
    reason_code: delay.reason_code,
    minutes_in_stage: delay.minutes_in_stage,
    redis_available: redisAvailable,
    rider_location_available: riderAssigned
      ? redisAvailable && isLiveRiderLocation(riderLocation)
      : null,
  };
}
