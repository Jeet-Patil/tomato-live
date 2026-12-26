import { env } from '../../config/env.js';
import { pool } from '../../db/postgres.js';
import { AppError } from '../../shared/errors.js';
import { getRiderLocations } from '../riders/riderLocation.store.js';
import { guardAnswer } from './answerGuard.js';
import { classifyDelay, isLiveRiderLocation } from './delayReasons.js';
import { GEMINI_TIMEOUT_MS, runGeminiSupport } from './geminiAgent.js';
import { buildTemplateAnswer } from './templates.js';
import {
  fetchOrderTimelineRows,
  fetchRiderLocationSafe,
  formatOrderStatusFact,
  formatRiderEtaFact,
  loadOrderForSupport,
} from './tools.js';

const DELAY_LOOKBACK_HOURS = 24;
const MAX_DELAYS_RETURNED = 100;

async function resolveTargetOrderId({ user, orderId }) {
  if (orderId) {
    return orderId;
  }

  if (user.role === 'admin') {
    throw AppError.badRequest(
      'order_id is required when an admin queries support',
      'ORDER_ID_REQUIRED',
    );
  }

  const { rows } = await pool.query(
    `SELECT id
     FROM orders
     WHERE customer_id = $1
     ORDER BY
       CASE WHEN status NOT IN ('DELIVERED', 'CANCELLED') THEN 0 ELSE 1 END ASC,
       created_at DESC,
       id DESC
     LIMIT 1`,
    [user.id],
  );

  if (rows.length === 0) {
    throw AppError.notFound('No orders found for your account', 'ORDER_NOT_FOUND');
  }

  return rows[0].id;
}

function getLatestCancelReason(timeline) {
  if (!Array.isArray(timeline)) return null;
  for (let i = timeline.length - 1; i >= 0; i -= 1) {
    const ev = timeline[i];
    if (
      ev?.to_status === 'CANCELLED' &&
      typeof ev.reason === 'string' &&
      ev.reason.trim().length > 0
    ) {
      return ev.reason.trim();
    }
  }
  return null;
}

function logGeminiSuccess({ latencyMs, rounds, toolCallsCount }) {
  console.info(
    `Support Gemini ok: ms=${latencyMs} rounds=${rounds} tool_calls=${toolCallsCount}`,
  );
}

function logFallback(reason, { statusCode = null, latencyMs = null, rounds = null } = {}) {
  const statusPart = Number.isInteger(statusCode) ? ` status=${statusCode}` : '';
  const latencyPart = Number.isFinite(latencyMs) ? ` ms=${latencyMs}` : '';
  const roundsPart = Number.isInteger(rounds) ? ` rounds=${rounds}` : '';
  console.warn(`Support Gemini fallback: reason=${reason}${statusPart}${latencyPart}${roundsPart}`);
}

export async function askSupport({
  user,
  orderId,
  question,
  now = Date.now(),
  geminiClient = null,
  geminiApiKey = env.GEMINI_API_KEY,
  geminiModel = env.GEMINI_MODEL,
  geminiTimeoutMs = GEMINI_TIMEOUT_MS,
  onFallback = null,
}) {
  // 1. Resolve order_id and enforce access check BEFORE calling Gemini.
  const targetOrderId = await resolveTargetOrderId({ user, orderId });
  const order = await loadOrderForSupport(targetOrderId, user);
  const [timeline, locationResult] = await Promise.all([
    fetchOrderTimelineRows(order.id),
    fetchRiderLocationSafe(order),
  ]);

  const { riderLocation, redisAvailable } = locationResult;
  const status = formatOrderStatusFact(order);
  const etaFact = formatRiderEtaFact(order, riderLocation, redisAvailable, now);
  const delay = classifyDelay({ order, riderLocation, redisAvailable, now });
  const riderLocationAvailable = order.rider_id
    ? redisAvailable && isLiveRiderLocation(riderLocation)
    : null;

  const facts = {
    status,
    timeline,
    eta: etaFact.eta,
    rider_location_available: riderLocationAvailable,
    redis_available: redisAvailable,
    delay,
  };

  // Parameterless tool executors bound strictly to this resolved, access-checked order.
  const toolExecutors = {
    getOrderStatus: async () => status,
    getOrderTimeline: async () => ({ order_id: order.id, events: timeline }),
    getRiderEta: async () => etaFact,
    getDelayReason: async () => ({
      order_id: order.id,
      status: order.status,
      delayed: delay.delayed,
      reason_code: delay.reason_code,
      minutes_in_stage: delay.minutes_in_stage,
      redis_available: redisAvailable,
      rider_location_available: riderLocationAvailable,
    }),
  };

  const geminiResult = await runGeminiSupport({
    question,
    toolExecutors,
    client: geminiClient,
    apiKey: geminiApiKey,
    model: geminiModel,
    timeoutMs: geminiTimeoutMs,
  });

  if (geminiResult.ok) {
    const cancelReason =
      order.status === 'CANCELLED' ? getLatestCancelReason(timeline) : null;
    const guarded = guardAnswer({
      answer: geminiResult.answer,
      realStatus: order.status,
      cancelReason,
    });
    if (guarded.ok) {
      logGeminiSuccess(geminiResult);
      return {
        order_id: order.id,
        answer: guarded.answer,
        facts,
        delay,
        source: 'gemini',
      };
    }

    logFallback(guarded.reason, {
      latencyMs: geminiResult.latencyMs,
      rounds: geminiResult.rounds,
    });
    onFallback?.({
      reason: guarded.reason,
      statusCode: null,
      latencyMs: geminiResult.latencyMs,
      rounds: geminiResult.rounds,
    });
  } else {
    logFallback(geminiResult.reason, {
      statusCode: geminiResult.statusCode,
      latencyMs: geminiResult.latencyMs,
      rounds: geminiResult.rounds,
    });
    onFallback?.({
      reason: geminiResult.reason,
      statusCode: geminiResult.statusCode,
      latencyMs: geminiResult.latencyMs,
      rounds: geminiResult.rounds,
    });
  }

  const answer = buildTemplateAnswer({ question, facts });

  return {
    order_id: order.id,
    answer,
    facts,
    delay,
    source: 'template',
  };
}

export async function listDelayedOrders({ now = Date.now() } = {}) {
  const nowMs = now instanceof Date ? now.getTime() : now;
  const since = new Date(nowMs - DELAY_LOOKBACK_HOURS * 60 * 60 * 1_000);

  const { rows } = await pool.query(
    `SELECT o.id,
            o.status,
            o.payment_status,
            o.rider_id,
            o.delivery_lat,
            o.delivery_lng,
            o.created_at,
            o.accepted_at,
            o.ready_at,
            o.picked_up_at,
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
     WHERE o.status NOT IN ('DELIVERED', 'CANCELLED')
       AND o.created_at >= $1
     ORDER BY o.created_at ASC`,
    [since],
  );

  const activeRiderIds = rows
    .filter((row) => row.rider_id && (row.status === 'READY' || row.status === 'PICKED_UP'))
    .map((row) => row.rider_id);

  let redisAvailable = true;
  let locationsByRider = new Map();
  if (activeRiderIds.length > 0) {
    try {
      locationsByRider = await getRiderLocations(activeRiderIds);
    } catch (err) {
      console.error('Support /delays failed to read rider locations from Redis:', err.message);
      redisAvailable = false;
    }
  }

  const delays = [];
  for (const row of rows) {
    const order = {
      id: row.id,
      status: row.status,
      payment_status: row.payment_status,
      rider_id: row.rider_id,
      delivery_location: { lat: row.delivery_lat, lng: row.delivery_lng },
      restaurant_location: { lat: row.restaurant_lat, lng: row.restaurant_lng },
      created_at: row.created_at,
      paid_at: row.paid_at,
      accepted_at: row.accepted_at,
      ready_at: row.ready_at,
      picked_up_at: row.picked_up_at,
    };
    const riderLocation = row.rider_id ? locationsByRider.get(row.rider_id) ?? null : null;
    const delay = classifyDelay({ order, riderLocation, redisAvailable, now: nowMs });

    if (delay.delayed) {
      delays.push({
        order_id: row.id,
        status: row.status,
        reason_code: delay.reason_code,
        minutes_in_stage: delay.minutes_in_stage,
        _createdAtMs: row.created_at instanceof Date ? row.created_at.getTime() : new Date(row.created_at).getTime(),
      });
    }
  }

  delays.sort((a, b) => {
    const minsDiff = (b.minutes_in_stage ?? -1) - (a.minutes_in_stage ?? -1);
    if (minsDiff !== 0) return minsDiff;
    return a._createdAtMs - b._createdAtMs;
  });

  return {
    delays: delays.slice(0, MAX_DELAYS_RETURNED).map(({ _createdAtMs, ...entry }) => entry),
  };
}
