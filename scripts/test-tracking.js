import 'dotenv/config';
import { createHmac, randomUUID } from 'node:crypto';
import Redis from 'ioredis';

const rawBaseUrl = process.argv[2] || process.env.BASE_URL || 'http://127.0.0.1:3000';
const BASE_URL = rawBaseUrl.replace(/\/+$/, '');
const isLocalTarget = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(BASE_URL);
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';

const EXPECTED_STATUS_KEYS = [
  'id',
  'status',
  'total',
  'payment_status',
  'rider_id',
  'updated_at',
];

const EXPECTED_SNAPSHOT_KEYS = [
  ...EXPECTED_STATUS_KEYS,
  'rider_location',
  'eta',
];

const EXPECTED_LOCATION_KEYS = [
  'rider_id',
  'lat',
  'lng',
  'recorded_at',
  'stale',
];

const EXPECTED_ETA_KEYS = [
  'seconds',
  'arrives_at',
  'stage',
  'stale',
];

const VALID_ETA_STAGES = new Set(['finding_rider', 'to_restaurant', 'to_customer']);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function assertExactKeys(obj, expectedKeys, label) {
  if (!obj || typeof obj !== 'object') {
    throw new Error(`${label}: expected JSON object payload, got ${JSON.stringify(obj)}`);
  }
  const actualKeys = Object.keys(obj).sort();
  const expectedSorted = [...expectedKeys].sort();
  if (actualKeys.length !== expectedSorted.length || actualKeys.some((k, i) => k !== expectedSorted[i])) {
    throw new Error(
      `${label}: expected keys ${JSON.stringify(expectedSorted)}, got ${JSON.stringify(actualKeys)}`,
    );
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
    throw new Error(
      `${label}: expected { error: { code, message, details } }, got ${JSON.stringify(body)}`,
    );
  }
}

function assertStatusPayload(data, label) {
  assertExactKeys(data, EXPECTED_STATUS_KEYS, label);
  if (typeof data.total !== 'number' || !Number.isFinite(data.total)) {
    throw new Error(`${label}: expected numeric total, got ${typeof data.total}`);
  }
}

function assertLocationPayload(data, label) {
  assertExactKeys(data, EXPECTED_LOCATION_KEYS, label);
  if (typeof data.lat !== 'number' || typeof data.lng !== 'number' || typeof data.stale !== 'boolean') {
    throw new Error(`${label}: invalid location field types: ${JSON.stringify(data)}`);
  }
}

function assertEtaPayload(data, label, { allowNull = false } = {}) {
  if (data === null) {
    if (allowNull) return;
    throw new Error(`${label}: expected ETA object, got null`);
  }
  assertExactKeys(data, EXPECTED_ETA_KEYS, label);
  if (!Number.isInteger(data.seconds) || data.seconds < 0) {
    throw new Error(`${label}: expected non-negative integer seconds, got ${JSON.stringify(data.seconds)}`);
  }
  if (!VALID_ETA_STAGES.has(data.stage)) {
    throw new Error(`${label}: invalid ETA stage ${JSON.stringify(data.stage)}`);
  }
  if (typeof data.stale !== 'boolean') {
    throw new Error(`${label}: expected boolean stale, got ${typeof data.stale}`);
  }
  if (typeof data.arrives_at !== 'string' || !Number.isFinite(Date.parse(data.arrives_at))) {
    throw new Error(`${label}: invalid arrives_at ${JSON.stringify(data.arrives_at)}`);
  }
}

function assertSnapshotPayload(data, label, { allowNullEta = false } = {}) {
  assertExactKeys(data, EXPECTED_SNAPSHOT_KEYS, label);
  if (typeof data.total !== 'number' || !Number.isFinite(data.total)) {
    throw new Error(`${label}: expected numeric total, got ${typeof data.total}`);
  }
  if (data.rider_location !== null) {
    assertLocationPayload(data.rider_location, `${label}.rider_location`);
  }
  assertEtaPayload(data.eta, `${label}.eta`, { allowNull: allowNullEta });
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

  function waitForEvent(predicate, timeoutMs = 10_000, label = 'event', startIndex = 0) {
    const existing = events.slice(startIndex).find(predicate);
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
        const match = events.slice(startIndex).find(predicate);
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
  // Render/Cloudflare strips X-Accel-Buffering from client-facing responses.
  if (isLocalTarget) {
    const xAccel = headers.get('x-accel-buffering') || '';
    if (xAccel !== 'no') {
      throw new Error(`${label}: expected X-Accel-Buffering "no", got "${xAccel}"`);
    }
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
  const samples = {};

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

  async function createOrder({ customerToken, restaurantId, deliveryLocation, totalItems = 1 }) {
    const res = await request('POST', '/api/orders', {
      token: customerToken,
      headers: { 'Idempotency-Key': `track-test-${randomUUID()}` },
      body: {
        restaurant_id: restaurantId,
        items: [{ name: 'Butter Chicken', quantity: totalItems, price: 250 }],
        delivery_location: deliveryLocation,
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

  async function pingRider(rider, coords) {
    const res = await request('POST', `/api/riders/${rider.id}/location`, {
      token: rider.token,
      body: coords,
    });
    if (res.status !== 200) {
      throw new Error(`Rider ping failed: HTTP ${res.status} ${res.rawText}`);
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

  async function acceptOrderViaDispatch(order, rider) {
    const offer = await waitForOffer(rider.id, rider.token, order.id);
    const acceptRes = await request(
      'POST',
      `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
      { token: rider.token },
    );
    if (acceptRes.status !== 200) {
      throw new Error(`Rider accept failed: HTTP ${acceptRes.status} ${acceptRes.rawText}`);
    }
    return acceptRes.body;
  }

  async function clearRiderGeo(riderIds) {
    if (!isLocalTarget || !process.env.REDIS_URL || riderIds.length === 0) return;
    const r = new Redis(process.env.REDIS_URL, { maxRetriesPerRequest: 1 });
    try {
      await r.zrem('riders:geo', ...riderIds);
      await r.del(...riderIds.map((id) => `rider:seen:${id}`));
    } finally {
      await r.quit().catch(() => r.disconnect());
    }
  }

  try {
    // Use an isolated coordinate region so only our test rider gets our offers.
    const near = { lat: 19.076 + Math.random() * 0.01, lng: 72.8777 + Math.random() * 0.01 };
    const delivery = { lat: near.lat + 0.03, lng: near.lng }; // ~3.3 km north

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

    // Second unrelated rider far away (outside 5 km dispatch radius) to verify no cross-rider leaks.
    const otherActors = await createEvalActors({
      riders: 1,
      restaurants: 0,
      customers: 0,
      near: { lat: near.lat + 0.2, lng: near.lng + 0.2 },
      rider_capacity: 2,
    });
    const otherRider = otherActors.riders[0];

    const baseOrder = await createOrder({
      customerToken: customer1.token,
      restaurantId: restaurant.id,
      deliveryLocation: delivery,
    });

    await runCheck('Auth & validation errors return JSON before SSE headers', async () => {
      const noToken = await openSseStream(`/api/orders/${baseOrder.id}/track`);
      if (noToken.ok || noToken.status !== 401) {
        throw new Error(`Expected 401 without token, got ${noToken.status}`);
      }
      if ((noToken.headers.get('content-type') || '').includes('text/event-stream')) {
        throw new Error('Expected JSON content-type on 401, got text/event-stream');
      }
      assertErrorEnvelope(noToken.body, 'no token');

      const badUuid = await openSseStream('/api/orders/not-a-uuid/track', {
        token: customer1.token,
      });
      if (badUuid.ok || badUuid.status !== 400) {
        throw new Error(`Expected 400 for invalid UUID, got ${badUuid.status}`);
      }
      assertErrorEnvelope(badUuid.body, 'bad uuid');

      const otherCust = await openSseStream(`/api/orders/${baseOrder.id}/track`, {
        token: customer2.token,
      });
      if (otherCust.ok || otherCust.status !== 403) {
        throw new Error(`Expected 403 for another customer, got ${otherCust.status}`);
      }
      assertErrorEnvelope(otherCust.body, 'other customer');

      const unknownOrder = await openSseStream(`/api/orders/${randomUUID()}/track`, {
        token: customer1.token,
      });
      if (unknownOrder.ok || unknownOrder.status !== 404) {
        throw new Error(`Expected 404 for unknown order, got ${unknownOrder.status}`);
      }
      assertErrorEnvelope(unknownOrder.body, 'unknown order');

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

    await runCheck('Header auth and query token auth return SSE headers and snapshot with rider_location & eta', async () => {
      const sHeader = await openSseStream(`/api/orders/${baseOrder.id}/track`, {
        token: customer1.token,
      });
      openStreams.push(sHeader);
      if (!sHeader.ok) {
        throw new Error(`Header auth stream failed: HTTP ${sHeader.status} ${sHeader.rawText}`);
      }
      assertSseHeaders(sHeader.headers, 'header auth');
      const snap1 = await sHeader.waitForEvent((e) => e.event === 'snapshot', 5_000, 'header snapshot');
      assertSnapshotPayload(snap1.data, 'header snapshot');
      if (sHeader.events[0].event !== 'snapshot') {
        throw new Error(`Expected first event to be snapshot, got ${sHeader.events[0].event}`);
      }
      if (snap1.data.rider_location !== null || snap1.data.eta.stage !== 'finding_rider' || snap1.data.eta.stale !== false) {
        throw new Error(`Unexpected unassigned snapshot: ${JSON.stringify(snap1.data)}`);
      }
      samples.snapshot = snap1.data;

      // Ensure no location event arrives before rider assignment even if riders ping.
      await pingRider(rider, { lat: near.lat + 0.002, lng: near.lng });
      await pingRider(otherRider, { lat: near.lat + 0.201, lng: near.lng + 0.2 });
      await sleep(300);
      if (sHeader.events.some((e) => e.event === 'location')) {
        throw new Error(`Unexpected location event before assignment: ${JSON.stringify(sHeader.events)}`);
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
      assertSnapshotPayload(snap2.data, 'query snapshot');
      if (snap2.data.id !== baseOrder.id || snap2.data.status !== 'PLACED') {
        throw new Error(`Unexpected snapshot data: ${JSON.stringify(snap2.data)}`);
      }
      sQuery.close();

      return 'both Bearer and ?access_token= deliver valid snapshot; no location before assignment';
    });

    let deliveredOrderId = null;

    await runCheck(
      'Full lifecycle with live rider location, ETA drop, PICKED_UP retarget, other-rider isolation, and nothing after DELIVERED',
      async () => {
        const order = await createOrder({
          customerToken: customer1.token,
          restaurantId: restaurant.id,
          deliveryLocation: delivery,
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
        assertSnapshotPayload(snap.data, 'lifecycle snapshot');
        if (snap.data.rider_location !== null || snap.data.eta.stage !== 'finding_rider') {
          throw new Error(`Unexpected initial snapshot: ${JSON.stringify(snap.data)}`);
        }

        // 1. Payment webhook
        await sendPaymentWebhook(order.id, order.total);
        const paidEvt = await stream.waitForEvent(
          (e) => e.event === 'status' && e.data.payment_status === 'SUCCEEDED',
          5_000,
          'payment SUCCEEDED',
        );
        assertStatusPayload(paidEvt.data, 'payment status');

        // 2. Restaurant accepts
        await setOrderStatus(order.id, restaurant.token, 'ACCEPTED');
        const acceptedEvt = await stream.waitForEvent(
          (e) => e.event === 'status' && e.data.status === 'ACCEPTED',
          5_000,
          'ACCEPTED',
        );
        assertStatusPayload(acceptedEvt.data, 'ACCEPTED status');

        // 3. Place rider ~3 km south of restaurant (still inside 5 km radius) and mark READY
        const farFromRest = { lat: near.lat - 0.027, lng: near.lng };
        await pingRider(rider, farFromRest);
        await setOrderStatus(order.id, restaurant.token, 'READY');
        await stream.waitForEvent(
          (e) => e.event === 'status' && e.data.status === 'READY',
          5_000,
          'READY',
        );

        // 4. Rider accepts -> rider_id appears + initial location + to_restaurant ETA
        const idxBeforeAssign = stream.events.length;
        await acceptOrderViaDispatch(order, rider);
        const assignedEvt = await stream.waitForEvent(
          (e) => e.event === 'status' && e.data.rider_id === rider.id,
          5_000,
          'rider assigned',
          idxBeforeAssign,
        );
        assertStatusPayload(assignedEvt.data, 'rider assigned status');
        const initLoc = await stream.waitForEvent(
          (e) => e.event === 'location' && e.data.rider_id === rider.id,
          5_000,
          'initial rider location',
          idxBeforeAssign,
        );
        assertLocationPayload(initLoc.data, 'initial location');
        const etaFar = await stream.waitForEvent(
          (e) => e.event === 'eta' && e.data.stage === 'to_restaurant',
          5_000,
          'initial to_restaurant eta',
          idxBeforeAssign,
        );
        assertEtaPayload(etaFar.data, 'etaFar');

        // 5. Another rider pings -> must NOT arrive on this stream
        const idxBeforeOtherPing = stream.events.length;
        await pingRider(otherRider, { lat: near.lat + 0.202, lng: near.lng + 0.2 });
        await sleep(300);
        const leaked = stream.events.slice(idxBeforeOtherPing).filter((e) => e.event === 'location');
        if (leaked.length > 0) {
          throw new Error(`Received another rider's location: ${JSON.stringify(leaked)}`);
        }

        // 6. Rider moves closer to restaurant -> location + lower ETA
        const idxBeforeCloserPing = stream.events.length;
        const closerToRest = { lat: near.lat - 0.002, lng: near.lng };
        await pingRider(rider, closerToRest);
        const locCloser = await stream.waitForEvent(
          (e) => e.event === 'location' && e.data.rider_id === rider.id && e.data.stale === false,
          5_000,
          'closer location',
          idxBeforeCloserPing,
        );
        assertLocationPayload(locCloser.data, 'closer location');
        const etaCloser = await stream.waitForEvent(
          (e) => e.event === 'eta' && e.data.stage === 'to_restaurant',
          5_000,
          'closer eta',
          idxBeforeCloserPing,
        );
        assertEtaPayload(etaCloser.data, 'etaCloser');
        if (!(etaCloser.data.seconds < etaFar.data.seconds)) {
          throw new Error(`Expected ETA to drop as rider gets closer (${etaFar.data.seconds}s -> ${etaCloser.data.seconds}s)`);
        }

        samples.location = locCloser.data;
        samples.eta = etaCloser.data;

        // 7. PICKED_UP -> stage changes to to_customer
        const idxBeforePickup = stream.events.length;
        await setOrderStatus(order.id, rider.token, 'PICKED_UP');
        await stream.waitForEvent(
          (e) => e.event === 'status' && e.data.status === 'PICKED_UP',
          5_000,
          'PICKED_UP',
          idxBeforePickup,
        );
        const etaPickup = await stream.waitForEvent(
          (e) => e.event === 'eta' && e.data.stage === 'to_customer',
          5_000,
          'to_customer eta after pickup',
          idxBeforePickup,
        );
        assertEtaPayload(etaPickup.data, 'etaPickup');

        // 8. Rider moves closer to customer -> to_customer ETA drops
        const idxBeforeCustPing = stream.events.length;
        await pingRider(rider, { lat: delivery.lat - 0.003, lng: delivery.lng });
        await stream.waitForEvent(
          (e) => e.event === 'location' && e.data.rider_id === rider.id,
          5_000,
          'near customer location',
          idxBeforeCustPing,
        );
        const etaNearCust = await stream.waitForEvent(
          (e) => e.event === 'eta' && e.data.stage === 'to_customer',
          5_000,
          'near customer eta',
          idxBeforeCustPing,
        );
        if (!(etaNearCust.data.seconds < etaPickup.data.seconds)) {
          throw new Error(`Expected to_customer ETA to drop (${etaPickup.data.seconds}s -> ${etaNearCust.data.seconds}s)`);
        }

        // 9. Rider delivers -> status, eta(null), end -> close; nothing after DELIVERED
        const idxBeforeDeliver = stream.events.length;
        await setOrderStatus(order.id, rider.token, 'DELIVERED');
        await stream.waitForEvent(
          (e) => e.event === 'status' && e.data.status === 'DELIVERED',
          5_000,
          'DELIVERED',
          idxBeforeDeliver,
        );
        const etaEnd = await stream.waitForEvent(
          (e) => e.event === 'eta' && e.data === null,
          5_000,
          'eta null on DELIVERED',
          idxBeforeDeliver,
        );
        assertEtaPayload(etaEnd.data, 'etaEnd', { allowNull: true });
        const endEvt = await stream.waitForEvent((e) => e.event === 'end', 5_000, 'end', idxBeforeDeliver);
        if (endEvt.data?.status !== 'DELIVERED') {
          throw new Error(`Unexpected end event payload: ${JSON.stringify(endEvt.data)}`);
        }
        await stream.waitForClose(5_000);

        const lastThree = stream.events.slice(-3).map((e) => e.event);
        if (lastThree[0] !== 'status' || lastThree[1] !== 'eta' || lastThree[2] !== 'end') {
          throw new Error(`Expected final events [status, eta, end], got ${JSON.stringify(lastThree)}`);
        }

        const finalCount = stream.events.length;
        await pingRider(rider, { lat: delivery.lat, lng: delivery.lng });
        await sleep(300);
        if (stream.events.length !== finalCount) {
          throw new Error(`Received unexpected events after DELIVERED: ${JSON.stringify(stream.events.slice(finalCount))}`);
        }

        return `to_restaurant ${etaFar.data.seconds}s->${etaCloser.data.seconds}s, to_customer ${etaPickup.data.seconds}s->${etaNearCust.data.seconds}s, closed cleanly`;
      },
    );

    let cancelledOrderId = null;

    await runCheck('Cancellation sends REFUNDED + CANCELLED + eta(null) + end and closes stream', async () => {
      const order = await createOrder({
        customerToken: customer1.token,
        restaurantId: restaurant.id,
        deliveryLocation: delivery,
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

      const idxBeforeCancel = stream.events.length;
      await setOrderStatus(order.id, customer1.token, 'CANCELLED', 'Changed mind');
      const cancelEvt = await stream.waitForEvent(
        (e) => e.event === 'status' && e.data.status === 'CANCELLED',
        5_000,
        'CANCELLED',
        idxBeforeCancel,
      );
      if (cancelEvt.data.payment_status !== 'REFUNDED') {
        throw new Error(`Expected payment_status REFUNDED on cancel, got ${cancelEvt.data.payment_status}`);
      }
      await stream.waitForEvent(
        (e) => e.event === 'eta' && e.data === null,
        5_000,
        'cancel eta null',
        idxBeforeCancel,
      );
      const endEvt = await stream.waitForEvent((e) => e.event === 'end', 5_000, 'cancel end', idxBeforeCancel);
      if (endEvt.data?.status !== 'CANCELLED') {
        throw new Error(`Unexpected cancel end payload: ${JSON.stringify(endEvt.data)}`);
      }
      await stream.waitForClose(5_000);

      return 'CANCELLED + REFUNDED + eta(null) + end delivered and closed';
    });

    await runCheck('Already-finished order sends snapshot(rider_location:null, eta:null) + end and closes immediately', async () => {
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
        assertSnapshotPayload(stream.events[0].data, `finished ${label} snapshot`, { allowNullEta: true });
        if (stream.events[0].data.rider_location !== null || stream.events[0].data.eta !== null) {
          throw new Error(`Expected null rider_location and eta for finished ${label}: ${JSON.stringify(stream.events[0].data)}`);
        }
        if (stream.events[1].event !== 'end' || stream.events[1].data.status !== expectedStatus) {
          throw new Error(`Unexpected end for ${label}: ${JSON.stringify(stream.events[1])}`);
        }
      }

      return 'DELIVERED and CANCELLED both emit [snapshot(null,null), end] and close';
    });

    await runCheck('Two subscribers on one order share updates and respect refcounted unsubscribe', async () => {
      const order = await createOrder({
        customerToken: customer1.token,
        restaurantId: restaurant.id,
        deliveryLocation: delivery,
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

    await runCheck('Two orders assigned to one rider both receive location and ETA updates', async () => {
      const order1 = await createOrder({
        customerToken: customer1.token,
        restaurantId: restaurant.id,
        deliveryLocation: delivery,
      });
      const order2 = await createOrder({
        customerToken: customer1.token,
        restaurantId: restaurant.id,
        deliveryLocation: { lat: delivery.lat + 0.01, lng: delivery.lng },
      });

      await pingRider(rider, { lat: near.lat - 0.01, lng: near.lng });

      for (const o of [order1, order2]) {
        await sendPaymentWebhook(o.id, o.total);
        await setOrderStatus(o.id, restaurant.token, 'ACCEPTED');
        await setOrderStatus(o.id, restaurant.token, 'READY');
        await acceptOrderViaDispatch(o, rider);
      }

      const [s1, s2] = await Promise.all([
        openSseStream(`/api/orders/${order1.id}/track`, { token: customer1.token }),
        openSseStream(`/api/orders/${order2.id}/track`, { token: customer1.token }),
      ]);
      openStreams.push(s1, s2);

      const [snap1, snap2] = await Promise.all([
        s1.waitForEvent((e) => e.event === 'snapshot', 5_000, 'order1 snapshot'),
        s2.waitForEvent((e) => e.event === 'snapshot', 5_000, 'order2 snapshot'),
      ]);
      assertSnapshotPayload(snap1.data, 'order1 snapshot');
      assertSnapshotPayload(snap2.data, 'order2 snapshot');
      if (!snap1.data.rider_location || !snap2.data.rider_location) {
        throw new Error('Expected both snapshots to include last known rider_location');
      }

      const idx1 = s1.events.length;
      const idx2 = s2.events.length;
      const pingCoords = { lat: near.lat - 0.004, lng: near.lng };
      await pingRider(rider, pingCoords);

      const [loc1, loc2, eta1, eta2] = await Promise.all([
        s1.waitForEvent((e) => e.event === 'location' && e.data.rider_id === rider.id, 5_000, 'order1 loc', idx1),
        s2.waitForEvent((e) => e.event === 'location' && e.data.rider_id === rider.id, 5_000, 'order2 loc', idx2),
        s1.waitForEvent((e) => e.event === 'eta' && e.data.stage === 'to_restaurant', 5_000, 'order1 eta', idx1),
        s2.waitForEvent((e) => e.event === 'eta' && e.data.stage === 'to_restaurant', 5_000, 'order2 eta', idx2),
      ]);
      assertLocationPayload(loc1.data, 'order1 loc');
      assertLocationPayload(loc2.data, 'order2 loc');
      assertEtaPayload(eta1.data, 'order1 eta');
      assertEtaPayload(eta2.data, 'order2 eta');

      // Clean up both orders by delivering them so rider capacity resets to 0.
      for (const o of [order1, order2]) {
        await setOrderStatus(o.id, rider.token, 'PICKED_UP');
        await setOrderStatus(o.id, rider.token, 'DELIVERED');
      }
      await Promise.all([s1.waitForClose(5_000), s2.waitForClose(5_000)]);

      return 'both orders received snapshot last-known loc + live ping location & eta';
    });

    await runCheck('Location and ETA mark stale after 60s without a ping and clear on next ping', async () => {
      const order = await createOrder({
        customerToken: customer1.token,
        restaurantId: restaurant.id,
        deliveryLocation: delivery,
      });

      await pingRider(rider, { lat: near.lat - 0.005, lng: near.lng });
      await sendPaymentWebhook(order.id, order.total);
      await setOrderStatus(order.id, restaurant.token, 'ACCEPTED');
      await setOrderStatus(order.id, restaurant.token, 'READY');
      await acceptOrderViaDispatch(order, rider);

      const stream = await openSseStream(`/api/orders/${order.id}/track`, {
        token: customer1.token,
      });
      openStreams.push(stream);
      const snap = await stream.waitForEvent((e) => e.event === 'snapshot', 5_000, 'stale test snapshot');
      assertSnapshotPayload(snap.data, 'stale snapshot');
      if (snap.data.rider_location?.stale !== false || snap.data.eta?.stale !== false) {
        throw new Error(`Expected fresh snapshot before wait: ${JSON.stringify(snap.data)}`);
      }

      const idxBeforeStale = stream.events.length;
      const staleLoc = await stream.waitForEvent(
        (e) => e.event === 'location' && e.data.stale === true,
        65_000,
        'stale location after 60s',
        idxBeforeStale,
      );
      assertLocationPayload(staleLoc.data, 'stale location');
      const staleEta = await stream.waitForEvent(
        (e) => e.event === 'eta' && e.data.stale === true,
        5_000,
        'stale eta after 60s',
        idxBeforeStale,
      );
      assertEtaPayload(staleEta.data, 'stale eta');

      const idxBeforeRecovery = stream.events.length;
      await pingRider(rider, { lat: near.lat - 0.003, lng: near.lng });
      const freshLoc = await stream.waitForEvent(
        (e) => e.event === 'location' && e.data.stale === false,
        5_000,
        'fresh location clearing stale',
        idxBeforeRecovery,
      );
      const freshEta = await stream.waitForEvent(
        (e) => e.event === 'eta' && e.data.stale === false,
        5_000,
        'fresh eta clearing stale',
        idxBeforeRecovery,
      );
      assertLocationPayload(freshLoc.data, 'fresh location');
      assertEtaPayload(freshEta.data, 'fresh eta');

      await setOrderStatus(order.id, rider.token, 'PICKED_UP');
      await setOrderStatus(order.id, rider.token, 'DELIVERED');
      await stream.waitForClose(5_000);

      return 'marked stale after 60s (location + eta) and cleared on next ping';
    });

    console.log('\n--- Sample SSE Event Payloads ---');
    if (samples.snapshot) console.log('sample snapshot:', JSON.stringify(samples.snapshot));
    if (samples.location) console.log('sample location:', JSON.stringify(samples.location));
    if (samples.eta) console.log('sample eta:', JSON.stringify(samples.eta));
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
    await clearRiderGeo(cleanupRiderIds).catch(() => {});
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
