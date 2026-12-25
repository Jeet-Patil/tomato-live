import 'dotenv/config';
import { createHmac, randomUUID } from 'node:crypto';
import Redis from 'ioredis';

const rawBaseUrl = process.argv[2] || process.env.BASE_URL || 'http://127.0.0.1:3000';
const BASE_URL = rawBaseUrl.replace(/\/+$/, '');
const isLocalTarget = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(BASE_URL);
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';

const EXPECTED_TRACKING_KEYS = [
  'id',
  'status',
  'total',
  'payment_status',
  'rider_id',
  'updated_at',
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
    throw new Error(
      `${label}: expected { error: { code, message, details } }, got ${JSON.stringify(body)}`,
    );
  }
}

function assertTrackingPayload(data, label) {
  if (!data || typeof data !== 'object') {
    throw new Error(`${label}: expected JSON object payload, got ${JSON.stringify(data)}`);
  }
  const actualKeys = Object.keys(data).sort();
  const expectedSorted = [...EXPECTED_TRACKING_KEYS].sort();
  if (actualKeys.length !== expectedSorted.length || actualKeys.some((k, i) => k !== expectedSorted[i])) {
    throw new Error(
      `${label}: expected keys ${JSON.stringify(expectedSorted)}, got ${JSON.stringify(actualKeys)}`,
    );
  }
  if (typeof data.total !== 'number' || !Number.isFinite(data.total)) {
    throw new Error(`${label}: expected numeric total, got ${typeof data.total}`);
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

  return { status: res.status, headers: res.headers, body: json, rawText: text };
}

/**
 * Connects to an SSE endpoint and incrementally parses events and comments.
 */
async function openSseStream(path, { token, queryToken } = {}) {
  const controller = new AbortController();
  const url = queryToken
    ? `${BASE_URL}${path}?access_token=${encodeURIComponent(queryToken)}`
    : `${BASE_URL}${path}`;
  const headers = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const res = await fetch(url, {
    method: 'GET',
    headers,
    signal: controller.signal,
  });

  if (!res.ok) {
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { ok: false, status: res.status, headers: res.headers, body: json, rawText: text };
  }

  const events = [];
  const comments = [];
  const waiters = [];
  let closed = false;
  let closeError = null;
  let resolveClosed;
  const closedPromise = new Promise((resolve) => {
    resolveClosed = resolve;
  });

  function wakeWaiters() {
    while (waiters.length > 0) {
      const check = waiters[0];
      if (check()) {
        waiters.shift();
      } else {
        break;
      }
    }
  }

  function pushEvent(eventName, rawData) {
    let data = rawData;
    try {
      data = JSON.parse(rawData);
    } catch {
      // keep raw string
    }
    events.push({ event: eventName, data });
    wakeWaiters();
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();

  (async () => {
    let buffer = '';
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        let boundary;
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);

          if (!block.trim()) continue;
          const lines = block.split(/\r?\n/);
          let eventName = 'message';
          const dataLines = [];

          for (const line of lines) {
            if (line.startsWith(':')) {
              comments.push(line.slice(1).trim());
              continue;
            }
            const colonIdx = line.indexOf(':');
            if (colonIdx === -1) continue;
            const field = line.slice(0, colonIdx);
            const val = line.slice(colonIdx + 1).replace(/^ /, '');
            if (field === 'event') {
              eventName = val;
            } else if (field === 'data') {
              dataLines.push(val);
            }
          }

          if (dataLines.length > 0) {
            pushEvent(eventName, dataLines.join('\n'));
          }
        }
      }
    } catch (err) {
      if (err.name !== 'AbortError') {
        closeError = err;
      }
    } finally {
      closed = true;
      resolveClosed();
      wakeWaiters();
    }
  })();

  function waitForEvent(predicate, timeoutMs = 10_000, label = 'event') {
    const existing = events.find(predicate);
    if (existing) return Promise.resolve(existing);
    if (closed) {
      return Promise.reject(
        new Error(`Stream closed before receiving ${label}. Events so far: ${JSON.stringify(events)}`),
      );
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(check);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(
          new Error(`Timed out after ${timeoutMs}ms waiting for ${label}. Events so far: ${JSON.stringify(events)}`),
        );
      }, timeoutMs);

      function check() {
        const match = events.find(predicate);
        if (match) {
          clearTimeout(timer);
          resolve(match);
          return true;
        }
        if (closed) {
          clearTimeout(timer);
          reject(
            new Error(`Stream closed before receiving ${label}. Events so far: ${JSON.stringify(events)}`),
          );
          return true;
        }
        return false;
      }

      waiters.push(check);
    });
  }

  async function waitForClose(timeoutMs = 5_000) {
    if (closed) return;
    let timer;
    await Promise.race([
      closedPromise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Stream did not close within ${timeoutMs}ms. Events: ${JSON.stringify(events)}`)),
          timeoutMs,
        );
      }),
    ]).finally(() => clearTimeout(timer));
  }

  function close() {
    controller.abort();
  }

  return {
    ok: true,
    status: res.status,
    headers: res.headers,
    events,
    comments,
    get closed() {
      return closed;
    },
    get closeError() {
      return closeError;
    },
    waitForEvent,
    waitForClose,
    close,
  };
}

function assertSseHeaders(headers, label) {
  const contentType = headers.get('content-type') || '';
  if (!contentType.includes('text/event-stream')) {
    throw new Error(`${label}: expected Content-Type text/event-stream, got "${contentType}"`);
  }
  const cacheControl = headers.get('cache-control') || '';
  if (cacheControl !== 'no-cache, no-transform') {
    throw new Error(`${label}: expected Cache-Control "no-cache, no-transform", got "${cacheControl}"`);
  }
  const xAccel = headers.get('x-accel-buffering') || '';
  if (xAccel !== 'no') {
    throw new Error(`${label}: expected X-Accel-Buffering "no", got "${xAccel}"`);
  }
}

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

async function main() {
  console.log(`Running SSE tracking tests against ${BASE_URL}`);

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

  const createdOrderIds = [];
  const cleanupRiderIds = [];
  const openStreams = [];

  async function createEvalActors(spec) {
    const res = await request('POST', '/api/eval/actors', { body: spec });
    if (res.status !== 201) {
      throw new Error(`POST /api/eval/actors failed: HTTP ${res.status} ${res.rawText}`);
    }
    for (const r of res.body.riders || []) {
      cleanupRiderIds.push(r.id);
    }
    return res.body;
  }

  async function createOrder({ customerToken, restaurantId, near, totalItems = 1 }) {
    const res = await request('POST', '/api/orders', {
      token: customerToken,
      headers: { 'Idempotency-Key': `track-test-${randomUUID()}` },
      body: {
        restaurant_id: restaurantId,
        items: [{ name: 'Butter Chicken', quantity: totalItems, price: 250 }],
        delivery_location: { lat: near.lat + 0.005, lng: near.lng + 0.005 },
      },
    });
    if (res.status !== 201) {
      throw new Error(`POST /api/orders failed: HTTP ${res.status} ${res.rawText}`);
    }
    createdOrderIds.push(res.body.id);
    return res.body;
  }

  async function sendPaymentWebhook(orderId, amount) {
    const rawBody = JSON.stringify({
      id: `evt_track_${randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount },
    });
    const res = await request('POST', '/api/payments/webhook', {
      headers: { 'X-Signature': signRawBody(rawBody) },
      rawBody,
    });
    if (res.status !== 200) {
      throw new Error(`Payment webhook failed: HTTP ${res.status} ${res.rawText}`);
    }
    return res.body;
  }

  async function setOrderStatus(orderId, token, status, reason) {
    const body = reason ? { status, reason } : { status };
    const res = await request('POST', `/api/orders/${orderId}/status`, { token, body });
    if (res.status !== 200) {
      throw new Error(`Status -> ${status} failed: HTTP ${res.status} ${res.rawText}`);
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
    throw new Error(`Timed out waiting for offer for order ${orderId} on rider ${riderId}`);
  }

  try {
    // Use an isolated coordinate far from other tests so our single rider receives our order.
    const near = { lat: 19.076 + Math.random() * 0.01, lng: 72.8777 + Math.random() * 0.01 };
    const actors = await createEvalActors({
      riders: 1,
      restaurants: 1,
      customers: 2,
      near,
      rider_capacity: 2,
    });
    const restaurant = actors.restaurants[0];
    const customer1 = actors.customers[0];
    const customer2 = actors.customers[1];
    const rider = actors.riders[0];

    const baseOrder = await createOrder({
      customerToken: customer1.token,
      restaurantId: restaurant.id,
      near,
    });

    await runCheck('Auth & validation errors return JSON before SSE headers', async () => {
      // No token
      const noToken = await openSseStream(`/api/orders/${baseOrder.id}/track`);
      if (noToken.ok || noToken.status !== 401) {
        throw new Error(`Expected 401 without token, got ${noToken.status}`);
      }
      if ((noToken.headers.get('content-type') || '').includes('text/event-stream')) {
        throw new Error('Expected JSON content-type on 401, got text/event-stream');
      }
      assertErrorEnvelope(noToken.body, 'no token');

      // Invalid UUID
      const badUuid = await openSseStream('/api/orders/not-a-uuid/track', {
        token: customer1.token,
      });
      if (badUuid.ok || badUuid.status !== 400) {
        throw new Error(`Expected 400 for invalid UUID, got ${badUuid.status}`);
      }
      assertErrorEnvelope(badUuid.body, 'bad uuid');

      // Another customer
      const otherCust = await openSseStream(`/api/orders/${baseOrder.id}/track`, {
        token: customer2.token,
      });
      if (otherCust.ok || otherCust.status !== 403) {
        throw new Error(`Expected 403 for another customer, got ${otherCust.status}`);
      }
      assertErrorEnvelope(otherCust.body, 'other customer');

      // Unknown order
      const unknownOrder = await openSseStream(`/api/orders/${randomUUID()}/track`, {
        token: customer1.token,
      });
      if (unknownOrder.ok || unknownOrder.status !== 404) {
        throw new Error(`Expected 404 for unknown order, got ${unknownOrder.status}`);
      }
      assertErrorEnvelope(unknownOrder.body, 'unknown order');

      // Ensure ?access_token= is NOT accepted on GET /api/orders/:id
      const queryOnGetOrder = await request(
        'GET',
        `/api/orders/${baseOrder.id}?access_token=${encodeURIComponent(customer1.token)}`,
      );
      if (queryOnGetOrder.status !== 401) {
        throw new Error(`Expected GET /api/orders/:id with ?access_token= to return 401, got ${queryOnGetOrder.status}`);
      }
      assertErrorEnvelope(queryOnGetOrder.body, 'query token on orders/:id');

      return '401, 400, 403, 404 JSON + query token rejected on GET /api/orders/:id';
    });

    await runCheck('Header auth and query token auth return SSE headers and snapshot first', async () => {
      const sHeader = await openSseStream(`/api/orders/${baseOrder.id}/track`, {
        token: customer1.token,
      });
      openStreams.push(sHeader);
      if (!sHeader.ok) {
        throw new Error(`Header auth stream failed: HTTP ${sHeader.status} ${sHeader.rawText}`);
      }
      assertSseHeaders(sHeader.headers, 'header auth');
      const snap1 = await sHeader.waitForEvent((e) => e.event === 'snapshot', 5_000, 'header snapshot');
      assertTrackingPayload(snap1.data, 'header snapshot');
      if (sHeader.events[0].event !== 'snapshot') {
        throw new Error(`Expected first event to be snapshot, got ${sHeader.events[0].event}`);
      }
      sHeader.close();

      const sQuery = await openSseStream(`/api/orders/${baseOrder.id}/track`, {
        queryToken: customer1.token,
      });
      openStreams.push(sQuery);
      if (!sQuery.ok) {
        throw new Error(`Query auth stream failed: HTTP ${sQuery.status} ${sQuery.rawText}`);
      }
      assertSseHeaders(sQuery.headers, 'query auth');
      const snap2 = await sQuery.waitForEvent((e) => e.event === 'snapshot', 5_000, 'query snapshot');
      assertTrackingPayload(snap2.data, 'query snapshot');
      if (snap2.data.id !== baseOrder.id || snap2.data.status !== 'PLACED') {
        throw new Error(`Unexpected snapshot data: ${JSON.stringify(snap2.data)}`);
      }
      sQuery.close();

      return 'both Bearer and ?access_token= deliver valid snapshot first';
    });

    let deliveredOrderId = null;

    await runCheck(
      'Full lifecycle: payment -> ACCEPTED -> READY -> rider accept -> PICKED_UP -> DELIVERED -> end',
      async () => {
        const order = await createOrder({
          customerToken: customer1.token,
          restaurantId: restaurant.id,
          near,
        });
        deliveredOrderId = order.id;

        const stream = await openSseStream(`/api/orders/${order.id}/track`, {
          token: customer1.token,
        });
        openStreams.push(stream);
        if (!stream.ok) {
          throw new Error(`Stream open failed: HTTP ${stream.status} ${stream.rawText}`);
        }
        assertSseHeaders(stream.headers, 'lifecycle');

        const snap = await stream.waitForEvent((e) => e.event === 'snapshot', 5_000, 'snapshot');
        assertTrackingPayload(snap.data, 'lifecycle snapshot');
        if (snap.data.status !== 'PLACED' || snap.data.payment_status !== 'PENDING' || snap.data.rider_id !== null) {
          throw new Error(`Unexpected initial snapshot: ${JSON.stringify(snap.data)}`);
        }

        // 1. Payment webhook
        await sendPaymentWebhook(order.id, order.total);
        const paidEvt = await stream.waitForEvent(
          (e) => e.event === 'status' && e.data.payment_status === 'SUCCEEDED',
          5_000,
          'payment SUCCEEDED',
        );
        assertTrackingPayload(paidEvt.data, 'payment status');

        // 2. Restaurant accepts
        await setOrderStatus(order.id, restaurant.token, 'ACCEPTED');
        const acceptedEvt = await stream.waitForEvent(
          (e) => e.event === 'status' && e.data.status === 'ACCEPTED',
          5_000,
          'ACCEPTED',
        );
        assertTrackingPayload(acceptedEvt.data, 'ACCEPTED status');

        // 3. Restaurant marks READY (triggers dispatch)
        await setOrderStatus(order.id, restaurant.token, 'READY');
        await stream.waitForEvent(
          (e) => e.event === 'status' && e.data.status === 'READY',
          5_000,
          'READY',
        );

        // 4. Rider receives offer and accepts (rider_id appears)
        const offer = await waitForOffer(rider.id, rider.token, order.id);
        const acceptRes = await request(
          'POST',
          `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
          { token: rider.token },
        );
        if (acceptRes.status !== 200) {
          throw new Error(`Rider accept failed: HTTP ${acceptRes.status} ${acceptRes.rawText}`);
        }
        const assignedEvt = await stream.waitForEvent(
          (e) => e.event === 'status' && e.data.rider_id === rider.id,
          5_000,
          'rider assigned',
        );
        assertTrackingPayload(assignedEvt.data, 'rider assigned status');

        // 5. Rider picks up
        await setOrderStatus(order.id, rider.token, 'PICKED_UP');
        await stream.waitForEvent(
          (e) => e.event === 'status' && e.data.status === 'PICKED_UP',
          5_000,
          'PICKED_UP',
        );

        // 6. Rider delivers -> end -> close
        await setOrderStatus(order.id, rider.token, 'DELIVERED');
        await stream.waitForEvent(
          (e) => e.event === 'status' && e.data.status === 'DELIVERED',
          5_000,
          'DELIVERED',
        );
        const endEvt = await stream.waitForEvent((e) => e.event === 'end', 5_000, 'end');
        if (endEvt.data?.status !== 'DELIVERED') {
          throw new Error(`Unexpected end event payload: ${JSON.stringify(endEvt.data)}`);
        }
        await stream.waitForClose(5_000);

        const lastTwo = stream.events.slice(-2).map((e) => e.event);
        if (lastTwo[0] !== 'status' || lastTwo[1] !== 'end') {
          throw new Error(`Expected final events [status, end], got ${JSON.stringify(lastTwo)}`);
        }

        return `${stream.events.length} events received, closed after DELIVERED`;
      },
    );

    let cancelledOrderId = null;

    await runCheck('Cancellation sends REFUNDED + CANCELLED + end and closes stream', async () => {
      const order = await createOrder({
        customerToken: customer1.token,
        restaurantId: restaurant.id,
        near,
      });
      cancelledOrderId = order.id;

      const stream = await openSseStream(`/api/orders/${order.id}/track`, {
        token: customer1.token,
      });
      openStreams.push(stream);
      await stream.waitForEvent((e) => e.event === 'snapshot', 5_000, 'cancel snapshot');

      await sendPaymentWebhook(order.id, order.total);
      await stream.waitForEvent(
        (e) => e.event === 'status' && e.data.payment_status === 'SUCCEEDED',
        5_000,
        'cancel payment',
      );

      await setOrderStatus(order.id, customer1.token, 'CANCELLED', 'Changed mind');
      const cancelEvt = await stream.waitForEvent(
        (e) => e.event === 'status' && e.data.status === 'CANCELLED',
        5_000,
        'CANCELLED',
      );
      if (cancelEvt.data.payment_status !== 'REFUNDED') {
        throw new Error(`Expected payment_status REFUNDED on cancel, got ${cancelEvt.data.payment_status}`);
      }
      const endEvt = await stream.waitForEvent((e) => e.event === 'end', 5_000, 'cancel end');
      if (endEvt.data?.status !== 'CANCELLED') {
        throw new Error(`Unexpected cancel end payload: ${JSON.stringify(endEvt.data)}`);
      }
      await stream.waitForClose(5_000);

      return 'CANCELLED + REFUNDED + end delivered and closed';
    });

    await runCheck('Already-finished order sends snapshot + end and closes immediately', async () => {
      for (const [label, orderId, expectedStatus] of [
        ['DELIVERED', deliveredOrderId, 'DELIVERED'],
        ['CANCELLED', cancelledOrderId, 'CANCELLED'],
      ]) {
        if (!orderId) throw new Error(`Missing ${label} order from previous test`);
        const stream = await openSseStream(`/api/orders/${orderId}/track`, {
          token: customer1.token,
        });
        openStreams.push(stream);
        if (!stream.ok) {
          throw new Error(`Finished order ${label} failed: HTTP ${stream.status}`);
        }
        assertSseHeaders(stream.headers, `finished ${label}`);
        await stream.waitForClose(5_000);

        if (stream.events.length !== 2) {
          throw new Error(
            `Expected exactly 2 events [snapshot, end] for ${label}, got ${JSON.stringify(stream.events)}`,
          );
        }
        if (stream.events[0].event !== 'snapshot' || stream.events[0].data.status !== expectedStatus) {
          throw new Error(`Unexpected snapshot for ${label}: ${JSON.stringify(stream.events[0])}`);
        }
        assertTrackingPayload(stream.events[0].data, `finished ${label} snapshot`);
        if (stream.events[1].event !== 'end' || stream.events[1].data.status !== expectedStatus) {
          throw new Error(`Unexpected end for ${label}: ${JSON.stringify(stream.events[1])}`);
        }
      }

      return 'DELIVERED and CANCELLED both emit [snapshot, end] and close';
    });

    await runCheck('Two subscribers on one order share updates and respect refcounted unsubscribe', async () => {
      const order = await createOrder({
        customerToken: customer1.token,
        restaurantId: restaurant.id,
        near,
      });

      const [streamA, streamB] = await Promise.all([
        openSseStream(`/api/orders/${order.id}/track`, { token: customer1.token }),
        openSseStream(`/api/orders/${order.id}/track`, { queryToken: customer1.token }),
      ]);
      openStreams.push(streamA, streamB);

      if (!streamA.ok || !streamB.ok) {
        throw new Error(`Failed to open streams: A=${streamA.status}, B=${streamB.status}`);
      }

      await Promise.all([
        streamA.waitForEvent((e) => e.event === 'snapshot', 5_000, 'A snapshot'),
        streamB.waitForEvent((e) => e.event === 'snapshot', 5_000, 'B snapshot'),
      ]);

      // Both receive payment update
      await sendPaymentWebhook(order.id, order.total);
      await Promise.all([
        streamA.waitForEvent(
          (e) => e.event === 'status' && e.data.payment_status === 'SUCCEEDED',
          5_000,
          'A payment',
        ),
        streamB.waitForEvent(
          (e) => e.event === 'status' && e.data.payment_status === 'SUCCEEDED',
          5_000,
          'B payment',
        ),
      ]);

      // Close A; B must STILL receive subsequent ACCEPTED and CANCELLED updates
      streamA.close();
      await streamA.waitForClose(5_000);
      await sleep(150);

      await setOrderStatus(order.id, restaurant.token, 'ACCEPTED');
      await streamB.waitForEvent(
        (e) => e.event === 'status' && e.data.status === 'ACCEPTED',
        5_000,
        'B ACCEPTED after A closed',
      );

      await setOrderStatus(order.id, restaurant.token, 'CANCELLED', 'Done testing');
      await streamB.waitForEvent(
        (e) => e.event === 'status' && e.data.status === 'CANCELLED',
        5_000,
        'B CANCELLED after A closed',
      );
      await streamB.waitForEvent((e) => e.event === 'end', 5_000, 'B end');
      await streamB.waitForClose(5_000);

      return 'both received payment; closing A kept B subscribed through ACCEPTED and CANCELLED';
    });
  } finally {
    for (const s of openStreams) {
      if (s && s.ok && !s.closed) s.close();
    }
    for (const orderId of createdOrderIds) {
      await request('POST', `/api/orders/${orderId}/status`, {
        token: adminToken,
        body: { status: 'CANCELLED', reason: 'test-tracking cleanup' },
      }).catch(() => {});
    }
    if (isLocalTarget && process.env.REDIS_URL && cleanupRiderIds.length > 0) {
      const cleanupRedis = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: 1 });
      try {
        await cleanupRedis.zrem('riders:geo', ...cleanupRiderIds);
        await cleanupRedis.del(...cleanupRiderIds.map((id) => `rider:seen:${id}`));
      } catch {
        // best-effort cleanup
      } finally {
        await cleanupRedis.quit().catch(() => cleanupRedis.disconnect());
      }
    }
  }

  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  console.log(`\nSummary: ${passed}/${results.length} passed, ${failed} failed`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Fatal error:', err.message);
  process.exit(1);
});
