import 'dotenv/config';
import { createHmac, randomUUID } from 'node:crypto';
import pg from 'pg';
import { closePostgres } from '../src/db/postgres.js';
import { closeRedis } from '../src/db/redis.js';
import {
  classifyDelay,
  DELAY_REASON_CODES,
  DELAY_THRESHOLDS,
} from '../src/modules/support/delayReasons.js';
import { buildTemplateAnswer } from '../src/modules/support/templates.js';
import {
  getDelayReason,
  getOrderStatus,
  getOrderTimeline,
  getRiderEta,
} from '../src/modules/support/tools.js';
import { ETA_CONSTANTS, travelSeconds } from '../src/modules/tracking/eta.js';

const rawBaseUrl = process.argv[2] || process.env.BASE_URL || 'http://127.0.0.1:3000';
const BASE_URL = rawBaseUrl.replace(/\/+$/, '');
const isLocalTarget = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(BASE_URL);
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';

const results = [];

async function runCheck(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, passed: true, detail });
    console.log(`PASS: ${name}${detail ? ` — ${detail}` : ''}`);
  } catch (err) {
    results.push({ name, passed: false, detail: err.message });
    console.log(`FAIL: ${name} — ${err.message}`);
  }
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function assertTrue(condition, label) {
  if (!condition) {
    throw new Error(`${label}: expected truthy condition`);
  }
}

function assertExactKeys(obj, expectedKeys, label) {
  if (!obj || typeof obj !== 'object') {
    throw new Error(`${label}: expected object, got ${JSON.stringify(obj)}`);
  }
  const actual = Object.keys(obj).sort();
  const expected = [...expectedKeys].sort();
  if (actual.length !== expected.length || actual.some((k, i) => k !== expected[i])) {
    throw new Error(`${label}: expected keys ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function assertErrorEnvelope(body, label) {
  if (
    !body ||
    typeof body !== 'object' ||
    !body.error ||
    typeof body.error !== 'object' ||
    typeof body.error.code !== 'string' ||
    typeof body.error.message !== 'string' ||
    !('details' in body.error)
  ) {
    throw new Error(`${label}: expected { error: { code, message, details } }, got ${JSON.stringify(body)}`);
  }
}

function assertNoSensitiveFields(payload, label) {
  const serialized = JSON.stringify(payload);
  if (/password_hash|@|access_token|refresh_token|"token"/i.test(serialized)) {
    throw new Error(`${label}: response appears to contain sensitive data`);
  }
}

function signRawBody(rawBody, secret = WEBHOOK_SECRET, timestamp = Math.floor(Date.now() / 1000)) {
  const mac = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`, 'utf8').digest('hex');
  return `t=${timestamp},v1=${mac}`;
}

async function request(method, path, { token, headers = {}, body, rawBody } = {}) {
  const reqHeaders = { ...headers };
  if (token) {
    reqHeaders.Authorization = `Bearer ${token}`;
  }
  let payload;
  if (rawBody !== undefined) {
    if (!reqHeaders['Content-Type']) reqHeaders['Content-Type'] = 'application/json';
    payload = rawBody;
  } else if (body !== undefined) {
    reqHeaders['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }

  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: reqHeaders,
    body: payload,
  });

  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }

  return { status: res.status, body: json, rawText: text };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runUnitTests() {
  const NOW = Date.parse('2026-12-26T06:00:00.000Z');
  const REST = { lat: 19.076, lng: 72.8777 };
  const CUST = { lat: 19.096, lng: 72.8777 };
  const LIVE_LOC = { lat: 19.08, lng: 72.8777, recorded_at: new Date(NOW).toISOString(), stale: false };
  const STALE_LOC = { lat: 19.08, lng: 72.8777, recorded_at: null, stale: true };

  await runCheck('Unit: delay thresholds reuse eta.js constants', () => {
    assertEqual(DELAY_THRESHOLDS.PAYMENT_PENDING_MINUTES, 2, 'PAYMENT_PENDING_MINUTES');
    assertEqual(DELAY_THRESHOLDS.RESTAURANT_NOT_ACCEPTED_MINUTES, 5, 'RESTAURANT_NOT_ACCEPTED_MINUTES');
    assertEqual(DELAY_THRESHOLDS.KITCHEN_DELAY_MINUTES, ETA_CONSTANTS.PREP_TIME_MINUTES, 'KITCHEN_DELAY_MINUTES');
    assertEqual(DELAY_THRESHOLDS.NO_RIDER_AVAILABLE_MINUTES, ETA_CONSTANTS.ASSIGNMENT_WAIT_MINUTES, 'NO_RIDER_AVAILABLE_MINUTES');
    assertEqual(DELAY_THRESHOLDS.AWAITING_PICKUP_MINUTES, 10, 'AWAITING_PICKUP_MINUTES');
    assertEqual(DELAY_THRESHOLDS.SLOW_DELIVERY_BUFFER_MINUTES, 10, 'SLOW_DELIVERY_BUFFER_MINUTES');
    return 'constants ok';
  });

  await runCheck('Unit: PAYMENT_PENDING boundary (2m)', () => {
    const atBoundary = classifyDelay({
      order: { status: 'PLACED', payment_status: 'PENDING', created_at: new Date(NOW - 2 * 60_000).toISOString() },
      now: NOW,
    });
    assertEqual(atBoundary.delayed, false, 'at 2m delayed');
    assertEqual(atBoundary.reason_code, DELAY_REASON_CODES.ON_TIME, 'at 2m reason');
    assertEqual(atBoundary.minutes_in_stage, 2, 'at 2m minutes');

    const overBoundary = classifyDelay({
      order: { status: 'PLACED', payment_status: 'PENDING', created_at: new Date(NOW - (2 * 60_000 + 1)).toISOString() },
      now: NOW,
    });
    assertEqual(overBoundary.delayed, true, 'over 2m delayed');
    assertEqual(overBoundary.reason_code, DELAY_REASON_CODES.PAYMENT_PENDING, 'over 2m reason');

    const failedPayment = classifyDelay({
      order: { status: 'PLACED', payment_status: 'FAILED', created_at: new Date(NOW - 3 * 60_000).toISOString() },
      now: NOW,
    });
    assertEqual(failedPayment.reason_code, DELAY_REASON_CODES.PAYMENT_PENDING, 'FAILED unpaid reason');
    return '2m exact ON_TIME, 2m+1ms PAYMENT_PENDING';
  });

  await runCheck('Unit: RESTAURANT_NOT_ACCEPTED boundary (5m) and paid_at clock', () => {
    const atBoundary = classifyDelay({
      order: {
        status: 'PLACED',
        payment_status: 'SUCCEEDED',
        created_at: new Date(NOW - 10 * 60_000).toISOString(),
        paid_at: new Date(NOW - 5 * 60_000).toISOString(),
      },
      now: NOW,
    });
    assertEqual(atBoundary.delayed, false, 'at 5m delayed');
    assertEqual(atBoundary.reason_code, DELAY_REASON_CODES.ON_TIME, 'at 5m reason');
    assertEqual(atBoundary.minutes_in_stage, 5, 'at 5m uses paid_at');

    const overBoundary = classifyDelay({
      order: {
        status: 'PLACED',
        payment_status: 'SUCCEEDED',
        created_at: new Date(NOW - (5 * 60_000 + 1)).toISOString(),
      },
      now: NOW,
    });
    assertEqual(overBoundary.delayed, true, 'over 5m delayed');
    assertEqual(overBoundary.reason_code, DELAY_REASON_CODES.RESTAURANT_NOT_ACCEPTED, 'over 5m reason');
    return '5m exact ON_TIME, 5m+1ms RESTAURANT_NOT_ACCEPTED';
  });

  await runCheck('Unit: KITCHEN_DELAY boundary (15m)', () => {
    const atBoundary = classifyDelay({
      order: { status: 'ACCEPTED', accepted_at: new Date(NOW - 15 * 60_000).toISOString() },
      now: NOW,
    });
    assertEqual(atBoundary.delayed, false, 'at 15m delayed');
    assertEqual(atBoundary.reason_code, DELAY_REASON_CODES.ON_TIME, 'at 15m reason');

    const overBoundary = classifyDelay({
      order: { status: 'ACCEPTED', accepted_at: new Date(NOW - (15 * 60_000 + 1)).toISOString() },
      now: NOW,
    });
    assertEqual(overBoundary.delayed, true, 'over 15m delayed');
    assertEqual(overBoundary.reason_code, DELAY_REASON_CODES.KITCHEN_DELAY, 'over 15m reason');
    return '15m exact ON_TIME, 15m+1ms KITCHEN_DELAY';
  });

  await runCheck('Unit: NO_RIDER_AVAILABLE boundary (5m)', () => {
    const atBoundary = classifyDelay({
      order: { status: 'READY', rider_id: null, ready_at: new Date(NOW - 5 * 60_000).toISOString() },
      now: NOW,
    });
    assertEqual(atBoundary.delayed, false, 'at 5m delayed');
    assertEqual(atBoundary.reason_code, DELAY_REASON_CODES.ON_TIME, 'at 5m reason');

    const overBoundary = classifyDelay({
      order: { status: 'READY', rider_id: null, ready_at: new Date(NOW - (5 * 60_000 + 1)).toISOString() },
      now: NOW,
    });
    assertEqual(overBoundary.delayed, true, 'over 5m delayed');
    assertEqual(overBoundary.reason_code, DELAY_REASON_CODES.NO_RIDER_AVAILABLE, 'over 5m reason');
    return '5m exact ON_TIME, 5m+1ms NO_RIDER_AVAILABLE';
  });

  await runCheck('Unit: RIDER_LOCATION_UNAVAILABLE priority and Redis-down suppression', () => {
    const readyNoLoc = classifyDelay({
      order: { status: 'READY', rider_id: 'r1', ready_at: new Date(NOW - 12 * 60_000).toISOString() },
      riderLocation: null,
      redisAvailable: true,
      now: NOW,
    });
    assertEqual(readyNoLoc.delayed, true, 'READY null loc delayed');
    assertEqual(readyNoLoc.reason_code, DELAY_REASON_CODES.RIDER_LOCATION_UNAVAILABLE, 'beats AWAITING_PICKUP');

    const readyStaleLoc = classifyDelay({
      order: { status: 'READY', rider_id: 'r1', ready_at: new Date(NOW - 2 * 60_000).toISOString() },
      riderLocation: STALE_LOC,
      redisAvailable: true,
      now: NOW,
    });
    assertEqual(readyStaleLoc.reason_code, DELAY_REASON_CODES.RIDER_LOCATION_UNAVAILABLE, 'stale loc');

    const pickedUpNoLoc = classifyDelay({
      order: {
        status: 'PICKED_UP',
        rider_id: 'r1',
        picked_up_at: new Date(NOW - 60 * 60_000).toISOString(),
        restaurant_location: REST,
        delivery_location: CUST,
      },
      riderLocation: null,
      redisAvailable: true,
      now: NOW,
    });
    assertEqual(pickedUpNoLoc.reason_code, DELAY_REASON_CODES.RIDER_LOCATION_UNAVAILABLE, 'beats SLOW_DELIVERY');

    const readyRedisDown = classifyDelay({
      order: { status: 'READY', rider_id: 'r1', ready_at: new Date(NOW - 12 * 60_000).toISOString() },
      riderLocation: null,
      redisAvailable: false,
      now: NOW,
    });
    assertEqual(readyRedisDown.reason_code, DELAY_REASON_CODES.AWAITING_PICKUP, 'Redis down falls through to AWAITING_PICKUP');

    const readyRedisDownFresh = classifyDelay({
      order: { status: 'READY', rider_id: 'r1', ready_at: new Date(NOW - 2 * 60_000).toISOString() },
      riderLocation: null,
      redisAvailable: false,
      now: NOW,
    });
    assertEqual(readyRedisDownFresh.delayed, false, 'Redis down fresh delayed');
    assertEqual(readyRedisDownFresh.reason_code, DELAY_REASON_CODES.ON_TIME, 'Redis down fresh ON_TIME');

    const pickedUpRedisDown = classifyDelay({
      order: {
        status: 'PICKED_UP',
        rider_id: 'r1',
        picked_up_at: new Date(NOW - 60 * 60_000).toISOString(),
        restaurant_location: REST,
        delivery_location: CUST,
      },
      riderLocation: null,
      redisAvailable: false,
      now: NOW,
    });
    assertEqual(pickedUpRedisDown.reason_code, DELAY_REASON_CODES.SLOW_DELIVERY, 'Redis down falls through to SLOW_DELIVERY');
    return 'priority & Redis-down suppression ok';
  });

  await runCheck('Unit: AWAITING_PICKUP boundary (10m)', () => {
    const atBoundary = classifyDelay({
      order: { status: 'READY', rider_id: 'r1', ready_at: new Date(NOW - 10 * 60_000).toISOString() },
      riderLocation: LIVE_LOC,
      now: NOW,
    });
    assertEqual(atBoundary.delayed, false, 'at 10m delayed');
    assertEqual(atBoundary.reason_code, DELAY_REASON_CODES.ON_TIME, 'at 10m reason');

    const overBoundary = classifyDelay({
      order: { status: 'READY', rider_id: 'r1', ready_at: new Date(NOW - (10 * 60_000 + 1)).toISOString() },
      riderLocation: LIVE_LOC,
      now: NOW,
    });
    assertEqual(overBoundary.delayed, true, 'over 10m delayed');
    assertEqual(overBoundary.reason_code, DELAY_REASON_CODES.AWAITING_PICKUP, 'over 10m reason');
    return '10m exact ON_TIME, 10m+1ms AWAITING_PICKUP';
  });

  await runCheck('Unit: SLOW_DELIVERY boundary (travelSeconds + 10m)', () => {
    const thresholdMs = (travelSeconds(REST, CUST) + 10 * 60) * 1_000;
    const atBoundary = classifyDelay({
      order: {
        status: 'PICKED_UP',
        rider_id: 'r1',
        picked_up_at: new Date(NOW - Math.floor(thresholdMs)).toISOString(),
        restaurant_location: REST,
        delivery_location: CUST,
      },
      riderLocation: LIVE_LOC,
      now: NOW,
    });
    assertEqual(atBoundary.delayed, false, 'at threshold delayed');
    assertEqual(atBoundary.reason_code, DELAY_REASON_CODES.ON_TIME, 'at threshold reason');

    const overBoundary = classifyDelay({
      order: {
        status: 'PICKED_UP',
        rider_id: 'r1',
        picked_up_at: new Date(NOW - (Math.ceil(thresholdMs) + 1000)).toISOString(),
        restaurant_location: REST,
        delivery_location: CUST,
      },
      riderLocation: LIVE_LOC,
      now: NOW,
    });
    assertEqual(overBoundary.delayed, true, 'over threshold delayed');
    assertEqual(overBoundary.reason_code, DELAY_REASON_CODES.SLOW_DELIVERY, 'over threshold reason');
    return `threshold=${Math.round(thresholdMs / 1000)}s`;
  });

  await runCheck('Unit: DELIVERED and CANCELLED return NOT_APPLICABLE', () => {
    for (const status of ['DELIVERED', 'CANCELLED']) {
      const res = classifyDelay({ order: { status, created_at: new Date(NOW - 3600_000).toISOString() }, now: NOW });
      assertEqual(res.delayed, false, `${status} delayed`);
      assertEqual(res.reason_code, DELAY_REASON_CODES.NOT_APPLICABLE, `${status} reason`);
      assertEqual(res.minutes_in_stage, null, `${status} minutes_in_stage`);
    }
    return 'both NOT_APPLICABLE';
  });

  await runCheck('Unit: templates stay grounded when data is missing or Redis is down', () => {
    const answerRedisDown = buildTemplateAnswer({
      question: 'Why is my order late?',
      facts: {
        status: { status: 'READY', payment_status: 'SUCCEEDED', restaurant_name: 'Test Kitchen', rider_assigned: true },
        timeline: [],
        eta: { seconds: 600, arrives_at: new Date(NOW + 600_000).toISOString(), stage: 'to_restaurant', stale: true },
        rider_location_available: false,
        redis_available: false,
        delay: { delayed: false, reason_code: 'ON_TIME', minutes_in_stage: null },
      },
    });
    assertTrue(answerRedisDown.includes('READY'), 'mentions real status');
    assertTrue(/unavailable/i.test(answerRedisDown), 'mentions unavailable location');
    assertTrue(/exact time in this stage is unavailable/i.test(answerRedisDown), 'does not invent stage minutes');

    const answerCancelled = buildTemplateAnswer({
      question: 'Where is my order?',
      facts: {
        status: { status: 'CANCELLED', payment_status: 'REFUNDED', restaurant_name: 'Test Kitchen', cancelled_at: null },
        timeline: [],
        eta: null,
        rider_location_available: null,
        redis_available: true,
        delay: { delayed: false, reason_code: 'NOT_APPLICABLE', minutes_in_stage: null },
      },
    });
    assertTrue(answerCancelled.includes('CANCELLED'), 'mentions CANCELLED');
    assertTrue(/refunded/i.test(answerCancelled), 'mentions refund');
    assertTrue(/cancellation time is unavailable/i.test(answerCancelled), 'does not invent cancel time');
    assertTrue(/no active ETA/i.test(answerCancelled), 'no invented ETA');
    return 'grounded template checks ok';
  });
}

async function runApiTests() {
  const adminEmail = process.env.SEED_ADMIN_EMAIL || 'admin@tomato.local';
  const adminPassword = process.env.SEED_ADMIN_PASSWORD;
  if (!adminPassword) {
    throw new Error('SEED_ADMIN_PASSWORD is required in environment');
  }

  const adminLoginRes = await request('POST', '/api/auth/login', {
    body: { email: adminEmail, password: adminPassword },
  });
  if (adminLoginRes.status !== 200 || !adminLoginRes.body?.token) {
    throw new Error(`Admin login failed: HTTP ${adminLoginRes.status}`);
  }
  const adminToken = adminLoginRes.body.token;
  const adminUser = { id: adminLoginRes.body.user.id, role: 'admin' };

  const actorsRes = await request('POST', '/api/eval/actors', {
    body: {
      riders: 1,
      restaurants: 1,
      customers: 3,
      near: { lat: 19.076, lng: 72.8777 },
      rider_capacity: 2,
    },
  });
  if (actorsRes.status !== 201) {
    throw new Error(`Failed to create eval actors: HTTP ${actorsRes.status} ${actorsRes.rawText}`);
  }

  const rest = actorsRes.body.restaurants[0];
  const custA = actorsRes.body.customers[0];
  const custB = actorsRes.body.customers[1];
  const custNoOrders = actorsRes.body.customers[2];
  const rider = actorsRes.body.riders[0];

  const createdOrderIds = [];
  const pool = isLocalTarget && process.env.DATABASE_URL
    ? new pg.Pool({ connectionString: process.env.DATABASE_URL })
    : null;

  async function createOrder(customer = custA) {
    const res = await request('POST', '/api/orders', {
      token: customer.token,
      headers: { 'Idempotency-Key': `support-test-${randomUUID()}` },
      body: {
        restaurant_id: rest.id,
        items: [{ name: 'Masala Dosa', quantity: 1, price: 180 }],
        delivery_location: { lat: 19.09, lng: 72.885 },
      },
    });
    if (res.status !== 201) {
      throw new Error(`Failed to create order: HTTP ${res.status} ${res.rawText}`);
    }
    createdOrderIds.push(res.body.id);
    return res.body;
  }

  async function payOrder(order) {
    const rawBody = JSON.stringify({
      id: `evt_support_${randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    const res = await request('POST', '/api/payments/webhook', {
      rawBody,
      headers: { 'X-Signature': signRawBody(rawBody) },
    });
    if (res.status !== 200) {
      throw new Error(`Payment webhook failed: HTTP ${res.status} ${res.rawText}`);
    }
    return res.body;
  }

  async function waitForOffer(riderId, riderToken, orderId, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = await request('GET', `/api/riders/${riderId}/offers`, { token: riderToken });
      if (res.status === 200) {
        const match = (res.body.offers || []).find((o) => o.order_id === orderId);
        if (match) return match;
      }
      await sleep(250);
    }
    throw new Error(`Timed out waiting for dispatch offer for order ${orderId}`);
  }

  try {
    await runCheck('API: auth & role restrictions on /ask and /delays', async () => {
      const noAuthAsk = await request('POST', '/api/support/ask', { body: { question: 'Where?' } });
      assertEqual(noAuthAsk.status, 401, 'no auth ask');
      assertErrorEnvelope(noAuthAsk.body, 'no auth ask');

      const badAuthAsk = await request('POST', '/api/support/ask', { token: 'bad.jwt.token', body: { question: 'Where?' } });
      assertEqual(badAuthAsk.status, 401, 'bad auth ask');
      assertErrorEnvelope(badAuthAsk.body, 'bad auth ask');

      const restAsk = await request('POST', '/api/support/ask', { token: rest.token, body: { question: 'Where?' } });
      assertEqual(restAsk.status, 403, 'restaurant ask');
      assertErrorEnvelope(restAsk.body, 'restaurant ask');

      const riderAsk = await request('POST', '/api/support/ask', { token: rider.token, body: { question: 'Where?' } });
      assertEqual(riderAsk.status, 403, 'rider ask');
      assertErrorEnvelope(riderAsk.body, 'rider ask');

      const noAuthDelays = await request('GET', '/api/support/delays');
      assertEqual(noAuthDelays.status, 401, 'no auth delays');
      assertErrorEnvelope(noAuthDelays.body, 'no auth delays');

      for (const [label, tok] of [['customer', custA.token], ['restaurant', rest.token], ['rider', rider.token]]) {
        const res = await request('GET', '/api/support/delays', { token: tok });
        assertEqual(res.status, 403, `${label} delays`);
        assertErrorEnvelope(res.body, `${label} delays`);
      }

      const adminDelays = await request('GET', '/api/support/delays', { token: adminToken });
      assertEqual(adminDelays.status, 200, 'admin delays');
      assertTrue(Array.isArray(adminDelays.body?.delays), 'delays array');
      return '401/403 enforced, admin gets 200';
    });

    await runCheck('API: validation & missing order_id behavior', async () => {
      const missingQ = await request('POST', '/api/support/ask', { token: custA.token, body: {} });
      assertEqual(missingQ.status, 400, 'missing question');
      assertErrorEnvelope(missingQ.body, 'missing question');

      const emptyQ = await request('POST', '/api/support/ask', { token: custA.token, body: { question: '   ' } });
      assertEqual(emptyQ.status, 400, 'empty question');

      const longQ = await request('POST', '/api/support/ask', { token: custA.token, body: { question: 'a'.repeat(501) } });
      assertEqual(longQ.status, 400, 'question > 500 chars');

      const badUuid = await request('POST', '/api/support/ask', {
        token: custA.token,
        body: { order_id: 'not-a-uuid', question: 'Where is my order?' },
      });
      assertEqual(badUuid.status, 400, 'bad order_id uuid');

      const unknownOrder = await request('POST', '/api/support/ask', {
        token: custA.token,
        body: { order_id: randomUUID(), question: 'Where is my order?' },
      });
      assertEqual(unknownOrder.status, 404, 'unknown order_id');
      assertErrorEnvelope(unknownOrder.body, 'unknown order_id');

      const adminNoOrderId = await request('POST', '/api/support/ask', {
        token: adminToken,
        body: { question: 'Where is this order?' },
      });
      assertEqual(adminNoOrderId.status, 400, 'admin missing order_id');
      assertEqual(adminNoOrderId.body?.error?.code, 'ORDER_ID_REQUIRED', 'admin error code');

      const custNoOrdersRes = await request('POST', '/api/support/ask', {
        token: custNoOrders.token,
        body: { question: 'Where is my order?' },
      });
      assertEqual(custNoOrdersRes.status, 404, 'customer with no orders');
      assertEqual(custNoOrdersRes.body?.error?.code, 'ORDER_NOT_FOUND', 'customer no orders code');
      return 'all validation & missing order_id checks ok';
    });

    const lifecycleOrder = await createOrder(custA);

    await runCheck('API: ownership matches GET /api/orders/:id', async () => {
      const getOrderOther = await request('GET', `/api/orders/${lifecycleOrder.id}`, { token: custB.token });
      const askOther = await request('POST', '/api/support/ask', {
        token: custB.token,
        body: { order_id: lifecycleOrder.id, question: 'Where is this order?' },
      });
      assertEqual(askOther.status, getOrderOther.status, 'matches GET /api/orders/:id status');
      assertEqual(askOther.status, 403, 'forbidden for other customer');
      assertEqual(askOther.body?.error?.code, getOrderOther.body?.error?.code, 'matches error code');

      const askAdmin = await request('POST', '/api/support/ask', {
        token: adminToken,
        body: { order_id: lifecycleOrder.id, question: 'Where is this order?' },
      });
      assertEqual(askAdmin.status, 200, 'admin allowed');
      assertNoSensitiveFields(askAdmin.body, 'admin ask response');
      return '403 matches GET /api/orders/:id, admin allowed';
    });

    await runCheck('API: full lifecycle answers match real order status', async () => {
      // PLACED (unpaid)
      const askPlaced = await request('POST', '/api/support/ask', {
        token: custA.token,
        body: { question: 'Where is my order?' }, // also tests default latest active order!
      });
      assertEqual(askPlaced.status, 200, 'PLACED status');
      assertExactKeys(askPlaced.body, ['order_id', 'answer', 'facts', 'delay', 'source'], 'ask response keys');
      assertEqual(askPlaced.body.order_id, lifecycleOrder.id, 'defaulted to active order');
      assertEqual(askPlaced.body.source, 'template', 'source template');
      assertEqual(askPlaced.body.facts.status.status, 'PLACED', 'facts PLACED');
      assertTrue(askPlaced.body.answer.includes('PLACED'), 'answer includes PLACED');
      assertNoSensitiveFields(askPlaced.body, 'PLACED response');

      // Pay -> PLACED (paid)
      await payOrder(lifecycleOrder);
      const askPaid = await request('POST', '/api/support/ask', {
        token: custA.token,
        body: { order_id: lifecycleOrder.id, question: 'Why is it waiting?' },
      });
      assertEqual(askPaid.status, 200, 'paid PLACED status');
      assertEqual(askPaid.body.facts.status.payment_status, 'SUCCEEDED', 'payment SUCCEEDED');
      assertTrue(askPaid.body.answer.includes('PLACED'), 'paid answer includes PLACED');

      // ACCEPTED
      await request('POST', `/api/orders/${lifecycleOrder.id}/status`, {
        token: rest.token,
        body: { status: 'ACCEPTED' },
      });
      const askAccepted = await request('POST', '/api/support/ask', {
        token: custA.token,
        body: { order_id: lifecycleOrder.id, question: 'When will it arrive?' },
      });
      assertEqual(askAccepted.body.facts.status.status, 'ACCEPTED', 'facts ACCEPTED');
      assertTrue(askAccepted.body.answer.includes('ACCEPTED'), 'answer includes ACCEPTED');

      // Ping rider near restaurant so dispatch picks them up and location is live
      await request('POST', `/api/riders/${rider.id}/location`, {
        token: rider.token,
        body: { lat: 19.0765, lng: 72.878 },
      });

      // READY
      await request('POST', `/api/orders/${lifecycleOrder.id}/status`, {
        token: rest.token,
        body: { status: 'READY' },
      });
      const offer = await waitForOffer(rider.id, rider.token, lifecycleOrder.id);
      const acceptRes = await request('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
        token: rider.token,
      });
      assertEqual(acceptRes.status, 200, 'rider accept');

      const askReady = await request('POST', '/api/support/ask', {
        token: custA.token,
        body: { order_id: lifecycleOrder.id, question: 'Where is my order?' },
      });
      assertEqual(askReady.body.facts.status.status, 'READY', 'facts READY');
      assertEqual(askReady.body.facts.status.rider_assigned, true, 'rider assigned');
      assertEqual(askReady.body.facts.rider_location_available, true, 'live location available');
      assertTrue(askReady.body.answer.includes('READY'), 'answer includes READY');

      // PICKED_UP
      await request('POST', `/api/orders/${lifecycleOrder.id}/status`, {
        token: rider.token,
        body: { status: 'PICKED_UP' },
      });
      const askPickedUp = await request('POST', '/api/support/ask', {
        token: custA.token,
        body: { order_id: lifecycleOrder.id, question: 'ETA please' },
      });
      assertEqual(askPickedUp.body.facts.status.status, 'PICKED_UP', 'facts PICKED_UP');
      assertEqual(askPickedUp.body.facts.eta.stage, 'to_customer', 'eta stage to_customer');
      assertTrue(askPickedUp.body.answer.includes('PICKED_UP'), 'answer includes PICKED_UP');

      // DELIVERED
      await request('POST', `/api/orders/${lifecycleOrder.id}/status`, {
        token: rider.token,
        body: { status: 'DELIVERED' },
      });
      const askDelivered = await request('POST', '/api/support/ask', {
        token: custA.token,
        body: { order_id: lifecycleOrder.id, question: 'Where is my order?' },
      });
      assertEqual(askDelivered.body.facts.status.status, 'DELIVERED', 'facts DELIVERED');
      assertEqual(askDelivered.body.facts.eta, null, 'DELIVERED eta null');
      assertEqual(askDelivered.body.delay.delayed, false, 'DELIVERED delayed false');
      assertEqual(askDelivered.body.delay.reason_code, 'NOT_APPLICABLE', 'DELIVERED NOT_APPLICABLE');
      assertTrue(askDelivered.body.answer.includes('DELIVERED'), 'answer includes DELIVERED');
      assertTrue(askDelivered.body.facts.timeline.length >= 5, 'timeline has >= 5 events');
      assertNoSensitiveFields(askDelivered.body, 'DELIVERED response');
      return 'PLACED -> paid -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED';
    });

    await runCheck('API: CANCELLED order with refund & reason, and default fallback to latest terminal order', async () => {
      const cancelOrder = await createOrder(custA);
      await payOrder(cancelOrder);
      const cancelRes = await request('POST', `/api/orders/${cancelOrder.id}/status`, {
        token: custA.token,
        body: { status: 'CANCELLED', reason: 'Changed my mind' },
      });
      assertEqual(cancelRes.status, 200, 'cancel status');

      // Both orders for custA are now terminal; omitting order_id should pick the latest one (cancelOrder).
      const askCancelled = await request('POST', '/api/support/ask', {
        token: custA.token,
        body: { question: 'Why was my order cancelled?' },
      });
      assertEqual(askCancelled.status, 200, 'ask cancelled');
      assertEqual(askCancelled.body.order_id, cancelOrder.id, 'latest terminal order picked');
      assertEqual(askCancelled.body.facts.status.status, 'CANCELLED', 'status CANCELLED');
      assertEqual(askCancelled.body.facts.status.payment_status, 'REFUNDED', 'payment REFUNDED');
      assertEqual(askCancelled.body.facts.eta, null, 'CANCELLED eta null');
      assertEqual(askCancelled.body.delay.reason_code, 'NOT_APPLICABLE', 'CANCELLED NOT_APPLICABLE');
      assertTrue(askCancelled.body.answer.includes('CANCELLED'), 'answer mentions CANCELLED');
      assertTrue(askCancelled.body.answer.includes('Changed my mind'), 'answer includes cancel reason');
      assertTrue(/refunded/i.test(askCancelled.body.answer), 'answer mentions refunded');
      assertNoSensitiveFields(askCancelled.body, 'CANCELLED response');
      return 'CANCELLED with refund + reason verified';
    });

    if (pool) {
      await runCheck('Local: direct tools.js access checks and plain JSON output', async () => {
        const ord = await createOrder(custA);
        const ownerUser = { id: custA.id, role: 'customer' };
        const otherUser = { id: custB.id, role: 'customer' };

        const status = await getOrderStatus(ord.id, ownerUser);
        const timeline = await getOrderTimeline(ord.id, ownerUser);
        const eta = await getRiderEta(ord.id, ownerUser);
        const delay = await getDelayReason(ord.id, ownerUser);

        assertEqual(status.status, 'PLACED', 'tool status');
        assertTrue(Array.isArray(timeline.events) && timeline.events.length === 1, 'tool timeline');
        assertTrue(eta.eta !== null, 'tool eta');
        assertEqual(delay.reason_code, 'ON_TIME', 'tool delay');
        assertNoSensitiveFields({ status, timeline, eta, delay }, 'tools output');

        for (const fn of [getOrderStatus, getOrderTimeline, getRiderEta, getDelayReason]) {
          let threwForbidden = false;
          try {
            await fn(ord.id, otherUser);
          } catch (err) {
            threwForbidden = err.statusCode === 403;
          }
          assertTrue(threwForbidden, `${fn.name} enforces 403`);
        }

        const adminStatus = await getOrderStatus(ord.id, adminUser);
        assertEqual(adminStatus.order_id, ord.id, 'admin tool access');
        return 'all 4 tools checked';
      });

      await runCheck('Local: GET /api/support/delays classifies backdated orders accurately', async () => {
        const unpaidDelayed = await createOrder(custA);
        const paidDelayed = await createOrder(custA);
        await payOrder(paidDelayed);
        const acceptedDelayed = await createOrder(custA);
        await payOrder(acceptedDelayed);
        await request('POST', `/api/orders/${acceptedDelayed.id}/status`, {
          token: rest.token,
          body: { status: 'ACCEPTED' },
        });
        const readyNoRiderDelayed = await createOrder(custA);
        await payOrder(readyNoRiderDelayed);
        await request('POST', `/api/orders/${readyNoRiderDelayed.id}/status`, {
          token: rest.token,
          body: { status: 'ACCEPTED' },
        });
        const oldOrder = await createOrder(custA);

        await pool.query(
          `UPDATE orders SET created_at = NOW() - INTERVAL '23 hours 50 minutes' WHERE id = $1`,
          [unpaidDelayed.id],
        );
        await pool.query(
          `UPDATE orders SET created_at = NOW() - INTERVAL '23 hours 45 minutes' WHERE id = $1`,
          [paidDelayed.id],
        );
        await pool.query(
          `UPDATE payment_events SET processed_at = NOW() - INTERVAL '23 hours 40 minutes' WHERE order_id = $1`,
          [paidDelayed.id],
        );
        await pool.query(
          `UPDATE orders
           SET created_at = NOW() - INTERVAL '23 hours 35 minutes',
               accepted_at = NOW() - INTERVAL '23 hours 30 minutes'
           WHERE id = $1`,
          [acceptedDelayed.id],
        );
        await pool.query(
          `UPDATE orders
           SET status = 'READY',
               rider_id = NULL,
               created_at = NOW() - INTERVAL '23 hours 25 minutes',
               accepted_at = NOW() - INTERVAL '23 hours 22 minutes',
               ready_at = NOW() - INTERVAL '23 hours 20 minutes'
           WHERE id = $1`,
          [readyNoRiderDelayed.id],
        );
        await pool.query(
          `UPDATE orders SET created_at = NOW() - INTERVAL '25 hours' WHERE id = $1`,
          [oldOrder.id],
        );

        const res = await request('GET', '/api/support/delays', { token: adminToken });
        assertEqual(res.status, 200, 'delays 200');
        assertTrue(Array.isArray(res.body.delays), 'delays is array');
        assertTrue(res.body.delays.length <= 100, 'max 100');
        for (const entry of res.body.delays) {
          assertExactKeys(entry, ['order_id', 'status', 'reason_code', 'minutes_in_stage'], 'delay entry keys');
        }

        const byId = new Map(res.body.delays.map((d) => [d.order_id, d]));
        const unpaidEntry = byId.get(unpaidDelayed.id);
        const paidEntry = byId.get(paidDelayed.id);
        const kitchenEntry = byId.get(acceptedDelayed.id);
        const noRiderEntry = byId.get(readyNoRiderDelayed.id);

        assertTrue(Boolean(unpaidEntry), 'unpaid delayed included');
        assertEqual(unpaidEntry.reason_code, 'PAYMENT_PENDING', 'unpaid reason');
        assertTrue(unpaidEntry.minutes_in_stage >= 1400, 'unpaid minutes >= 1400');

        assertTrue(Boolean(paidEntry), 'paid delayed included');
        assertEqual(paidEntry.reason_code, 'RESTAURANT_NOT_ACCEPTED', 'paid reason');
        assertTrue(paidEntry.minutes_in_stage >= 1400, 'paid minutes >= 1400');

        assertTrue(Boolean(kitchenEntry), 'kitchen delayed included');
        assertEqual(kitchenEntry.reason_code, 'KITCHEN_DELAY', 'kitchen reason');
        assertTrue(kitchenEntry.minutes_in_stage >= 1400, 'kitchen minutes >= 1400');

        assertTrue(Boolean(noRiderEntry), 'no rider delayed included');
        assertEqual(noRiderEntry.reason_code, 'NO_RIDER_AVAILABLE', 'no rider reason');
        assertTrue(noRiderEntry.minutes_in_stage >= 1390, 'no rider minutes >= 1390');

        assertTrue(!byId.has(oldOrder.id), 'order >24h excluded');
        assertTrue(!byId.has(lifecycleOrder.id), 'DELIVERED order excluded');
        return `found ${res.body.delays.length} delayed orders (cap <= 100), 4 reasons verified`;
      });
    }
  } finally {
    if (pool && createdOrderIds.length > 0) {
      await pool.query('DELETE FROM payment_events WHERE order_id = ANY($1::uuid[])', [createdOrderIds]).catch(() => {});
      await pool.query('DELETE FROM orders WHERE id = ANY($1::uuid[])', [createdOrderIds]).catch(() => {});
    }
    if (pool) {
      await pool.end().catch(() => {});
    }
  }
}

async function main() {
  console.log(`Running support tests (unit + API against ${BASE_URL})`);
  await runUnitTests();
  try {
    await runApiTests();
  } finally {
    await closePostgres().catch(() => {});
    await closeRedis().catch(() => {});
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  console.log(`\nSummary: ${passed}/${results.length} passed, ${failed} failed`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Fatal test error:', err.message);
  process.exitCode = 1;
});
