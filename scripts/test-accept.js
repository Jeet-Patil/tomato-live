import 'dotenv/config';
import { createHmac, randomUUID } from 'node:crypto';

const rawBaseUrl = process.argv[2] || process.env.BASE_URL || 'http://127.0.0.1:3000';
const BASE_URL = rawBaseUrl.replace(/\/+$/, '');
const isLocalTarget = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(BASE_URL);
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';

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
    throw new Error(`${label}: expected { error: { code, message, details } }, got ${JSON.stringify(body)}`);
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
  console.log(`Running offer accept tests against ${BASE_URL}`);

  const adminEmail = process.env.SEED_ADMIN_EMAIL || 'admin@tomato.local';
  const adminPassword = process.env.SEED_ADMIN_PASSWORD;
  if (!adminPassword) {
    throw new Error('SEED_ADMIN_PASSWORD is required in environment (to cancel test orders at cleanup)');
  }

  const adminLoginRes = await request('POST', '/api/auth/login', {
    body: { email: adminEmail, password: adminPassword },
  });
  if (adminLoginRes.status !== 200 || !adminLoginRes.body?.token) {
    throw new Error(`Admin login failed: HTTP ${adminLoginRes.status}`);
  }
  const adminToken = adminLoginRes.body.token;

  const trackedPings = [];
  const cleanupRiderIds = new Set();
  const createdOrderIds = [];
  let pingTimer = null;

  async function pingRider(entry) {
    const res = await request('POST', `/api/riders/${entry.riderId}/location`, {
      token: entry.token,
      body: { lat: entry.lat, lng: entry.lng },
    });
    if (res.status !== 200) {
      throw new Error(`Failed to ping rider ${entry.riderId}: HTTP ${res.status} ${res.rawText}`);
    }
  }

  async function trackAndPingRider(rider, coords) {
    const entry = { riderId: rider.id, token: rider.token, lat: coords.lat, lng: coords.lng };
    cleanupRiderIds.add(rider.id);
    trackedPings.push(entry);
    await pingRider(entry);
  }

  function startPinger() {
    pingTimer = setInterval(() => {
      for (const entry of trackedPings) {
        pingRider(entry).catch(() => {});
      }
    }, 15_000);
    pingTimer.unref?.();
  }

  function stopPinger() {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  }

  async function createActors({ riders = 0, restaurants = 0, customers = 0, near, rider_capacity = 2 }) {
    const res = await request('POST', '/api/eval/actors', {
      body: { riders, restaurants, customers, near, rider_capacity },
    });
    if (res.status !== 201) {
      throw new Error(`Failed to create eval actors: HTTP ${res.status} ${res.rawText}`);
    }
    for (const r of res.body.riders) cleanupRiderIds.add(r.id);
    return res.body;
  }

  async function createReadyOrder({ customer, restaurant, delivery, price = 150.5 }) {
    const orderRes = await request('POST', '/api/orders', {
      token: customer.token,
      headers: { 'Idempotency-Key': `accept-test-${randomUUID()}` },
      body: {
        restaurant_id: restaurant.id,
        items: [{ name: 'Accept Item', quantity: 1, price }],
        delivery_location: delivery,
      },
    });
    if (orderRes.status !== 201) {
      throw new Error(`Create order failed: HTTP ${orderRes.status} ${orderRes.rawText}`);
    }
    const order = orderRes.body;
    createdOrderIds.push(order.id);

    const raw = JSON.stringify({
      id: `evt_acc_${randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: price },
    });
    const payRes = await request('POST', '/api/payments/webhook', {
      headers: { 'X-Signature': signRawBody(raw) },
      rawBody: raw,
    });
    if (payRes.status !== 200) {
      throw new Error(`Payment webhook failed: HTTP ${payRes.status} ${payRes.rawText}`);
    }

    const accRes = await request('POST', `/api/orders/${order.id}/status`, {
      token: restaurant.token,
      body: { status: 'ACCEPTED' },
    });
    if (accRes.status !== 200) {
      throw new Error(`Accept order failed: HTTP ${accRes.status} ${accRes.rawText}`);
    }

    const readyRes = await request('POST', `/api/orders/${order.id}/status`, {
      token: restaurant.token,
      body: { status: 'READY' },
    });
    if (readyRes.status !== 200) {
      throw new Error(`READY transition failed: HTTP ${readyRes.status} ${readyRes.rawText}`);
    }

    return readyRes.body;
  }

  async function getOffers(rider) {
    const res = await request('GET', `/api/riders/${rider.id}/offers`, {
      token: rider.token,
    });
    if (res.status !== 200 || !Array.isArray(res.body?.offers)) {
      throw new Error(`GET offers failed for ${rider.id}: HTTP ${res.status} ${res.rawText}`);
    }
    return res.body.offers;
  }

  async function acceptOfferReq(riderId, offerId, token) {
    return request('POST', `/api/riders/${riderId}/offers/${offerId}/accept`, { token });
  }

  async function pollFor(fn, { timeoutMs = 12_000, intervalMs = 250 } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await fn();
      if (value) return value;
      await sleep(intervalMs);
    }
    return null;
  }

  let pgPool = null;
  let redisModule = null;
  let storeModule = null;

  try {
    if (isLocalTarget && process.env.DATABASE_URL) {
      const { default: pg } = await import('pg');
      pgPool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    }
    if (isLocalTarget && process.env.REDIS_URL) {
      redisModule = await import('../src/db/redis.js');
      storeModule = await import('../src/modules/riders/riderLocation.store.js');
    }

    startPinger();

    // 1. Happy path through DELIVERED (Surat)
    await runCheck('Happy path: accept -> PICKED_UP -> DELIVERED (and slot released once)', async () => {
      const origin = { lat: 21.1702, lng: 72.8311 };
      const actors = await createActors({
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: origin,
        rider_capacity: 2,
      });
      const [nearRider, otherRider] = actors.riders;
      const restaurant = actors.restaurants[0];
      const customer = actors.customers[0];

      await trackAndPingRider(nearRider, { lat: origin.lat + 0.001, lng: origin.lng });
      await trackAndPingRider(otherRider, { lat: origin.lat + 0.02, lng: origin.lng });

      const order = await createReadyOrder({ customer, restaurant, delivery: origin, price: 245.75 });

      const offer = await pollFor(async () => {
        const list = await getOffers(nearRider);
        return list.find((o) => o.order_id === order.id) ?? null;
      });
      if (!offer) throw new Error('near rider did not receive offer');

      const acceptRes = await acceptOfferReq(nearRider.id, offer.offer_id, nearRider.token);
      if (acceptRes.status !== 200) {
        throw new Error(`accept failed: ${acceptRes.status} ${acceptRes.rawText}`);
      }
      if (
        acceptRes.body?.offer_id !== offer.offer_id ||
        acceptRes.body?.order?.id !== order.id ||
        acceptRes.body?.order?.status !== 'READY' ||
        acceptRes.body?.order?.total !== 245.75
      ) {
        throw new Error(`unexpected accept body: ${acceptRes.rawText}`);
      }

      if (pgPool) {
        const { rows } = await pgPool.query('SELECT active_load FROM riders WHERE id = $1', [nearRider.id]);
        if (rows[0].active_load !== 1) throw new Error(`expected active_load=1 after accept, got ${rows[0].active_load}`);
      }

      // Unassigned rider cannot pick up.
      const wrongPickup = await request('POST', `/api/orders/${order.id}/status`, {
        token: otherRider.token,
        body: { status: 'PICKED_UP' },
      });
      if (wrongPickup.status !== 403) {
        throw new Error(`unassigned rider pickup expected 403, got ${wrongPickup.status}`);
      }

      const pickupRes = await request('POST', `/api/orders/${order.id}/status`, {
        token: nearRider.token,
        body: { status: 'PICKED_UP' },
      });
      if (pickupRes.status !== 200 || pickupRes.body.status !== 'PICKED_UP') {
        throw new Error(`PICKED_UP failed: ${pickupRes.status} ${pickupRes.rawText}`);
      }

      const deliveredRes = await request('POST', `/api/orders/${order.id}/status`, {
        token: nearRider.token,
        body: { status: 'DELIVERED' },
      });
      if (deliveredRes.status !== 200 || deliveredRes.body.status !== 'DELIVERED') {
        throw new Error(`DELIVERED failed: ${deliveredRes.status} ${deliveredRes.rawText}`);
      }

      // Repeat DELIVERED must fail and must not double-release slot.
      const repeatDelivered = await request('POST', `/api/orders/${order.id}/status`, {
        token: nearRider.token,
        body: { status: 'DELIVERED' },
      });
      if (repeatDelivered.status !== 409) {
        throw new Error(`repeat DELIVERED expected 409, got ${repeatDelivered.status}`);
      }

      if (pgPool) {
        const { rows } = await pgPool.query('SELECT active_load FROM riders WHERE id = $1', [nearRider.id]);
        if (rows[0].active_load !== 0) throw new Error(`expected active_load=0 after DELIVERED, got ${rows[0].active_load}`);
      }

      return `order_id=${order.id}, offer_id=${offer.offer_id}, delivered & slot released`;
    });

    // 2. 10 parallel accepts of one offer (Jaipur)
    await runCheck('10 parallel accepts of one offer are idempotent and increment active_load once', async () => {
      const origin = { lat: 26.9124, lng: 75.7873 };
      const actors = await createActors({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: origin,
        rider_capacity: 2,
      });
      const rider = actors.riders[0];
      const restaurant = actors.restaurants[0];
      const customer = actors.customers[0];

      await trackAndPingRider(rider, { lat: origin.lat + 0.001, lng: origin.lng });
      const order = await createReadyOrder({ customer, restaurant, delivery: origin, price: 120 });

      const offer = await pollFor(async () => {
        const list = await getOffers(rider);
        return list.find((o) => o.order_id === order.id) ?? null;
      });
      if (!offer) throw new Error('rider did not receive offer');

      const responses = await Promise.all(
        Array.from({ length: 10 }, () => acceptOfferReq(rider.id, offer.offer_id, rider.token)),
      );
      const bad = responses.filter(
        (r) =>
          r.status !== 200 ||
          r.body?.offer_id !== offer.offer_id ||
          r.body?.order?.id !== order.id ||
          r.body?.order?.status !== 'READY' ||
          r.body?.order?.total !== 120,
      );
      if (bad.length > 0) {
        throw new Error(`${bad.length}/10 parallel accepts failed (sample: ${bad[0].status} ${bad[0].rawText})`);
      }

      if (pgPool) {
        const { rows } = await pgPool.query('SELECT active_load FROM riders WHERE id = $1', [rider.id]);
        if (rows[0].active_load !== 1) {
          throw new Error(`expected active_load=1 after 10 parallel accepts, got ${rows[0].active_load}`);
        }
      }

      await request('POST', `/api/orders/${order.id}/status`, { token: rider.token, body: { status: 'PICKED_UP' } });
      await request('POST', `/api/orders/${order.id}/status`, { token: rider.token, body: { status: 'DELIVERED' } });

      return `10/10 returned 200 for offer_id=${offer.offer_id}, active_load=1`;
    });

    // 3. Another rider's offer and token (Nagpur)
    await runCheck("Another rider's offer, wrong token, wrong role, bad params rejected", async () => {
      const origin = { lat: 21.1458, lng: 79.0882 };
      const actors = await createActors({
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: origin,
        rider_capacity: 2,
      });
      const [riderA, riderB] = actors.riders;
      const restaurant = actors.restaurants[0];
      const customer = actors.customers[0];

      await trackAndPingRider(riderA, { lat: origin.lat + 0.001, lng: origin.lng });
      await trackAndPingRider(riderB, { lat: origin.lat + 0.02, lng: origin.lng });

      const order = await createReadyOrder({ customer, restaurant, delivery: origin });
      const offer = await pollFor(async () => {
        const list = await getOffers(riderA);
        return list.find((o) => o.order_id === order.id) ?? null;
      });
      if (!offer) throw new Error('riderA did not receive offer');

      // Rider B calling with own id and Rider A's offerId -> 404
      const otherOfferRes = await acceptOfferReq(riderB.id, offer.offer_id, riderB.token);
      if (otherOfferRes.status !== 404) {
        throw new Error(`other rider's offer expected 404, got ${otherOfferRes.status}: ${otherOfferRes.rawText}`);
      }
      assertErrorEnvelope(otherOfferRes.body, 'other rider offer');

      // Rider B calling with Rider A's id -> 403
      const otherTokenRes = await acceptOfferReq(riderA.id, offer.offer_id, riderB.token);
      if (otherTokenRes.status !== 403) {
        throw new Error(`other rider token expected 403, got ${otherTokenRes.status}: ${otherTokenRes.rawText}`);
      }
      assertErrorEnvelope(otherTokenRes.body, 'other rider token');

      // Wrong roles -> 403
      for (const [label, token] of [['customer', customer.token], ['restaurant', restaurant.token], ['admin', adminToken]]) {
        const r = await acceptOfferReq(riderA.id, offer.offer_id, token);
        if (r.status !== 403) throw new Error(`${label} expected 403, got ${r.status}`);
        assertErrorEnvelope(r.body, label);
      }

      // No token -> 401
      const noToken = await acceptOfferReq(riderA.id, offer.offer_id, undefined);
      if (noToken.status !== 401) throw new Error(`no token expected 401, got ${noToken.status}`);
      assertErrorEnvelope(noToken.body, 'no token');

      // Invalid UUID -> 400
      const badUuid = await acceptOfferReq(riderA.id, 'not-a-uuid', riderA.token);
      if (badUuid.status !== 400) throw new Error(`bad uuid expected 400, got ${badUuid.status}`);
      assertErrorEnvelope(badUuid.body, 'bad uuid');

      // Unknown offer -> 404
      const unknown = await acceptOfferReq(riderA.id, randomUUID(), riderA.token);
      if (unknown.status !== 404) throw new Error(`unknown offer expected 404, got ${unknown.status}`);
      assertErrorEnvelope(unknown.body, 'unknown offer');

      return 'other_offer=404, other_token=403, wrong_roles=403, no_token=401, bad_uuid=400, unknown=404';
    });

    // 4. Late accept after 30s (Lucknow + local overdue PENDING check in Indore)
    await runCheck('Late accept fails with 409 OFFER_EXPIRED (both overdue PENDING and after 30s timeout)', async () => {
      if (pgPool) {
        const originLocal = { lat: 22.7196, lng: 75.8577 }; // Indore
        const localActors = await createActors({
          riders: 1,
          restaurants: 1,
          customers: 1,
          near: originLocal,
          rider_capacity: 2,
        });
        const rLocal = localActors.riders[0];
        await trackAndPingRider(rLocal, { lat: originLocal.lat + 0.001, lng: originLocal.lng });
        const oLocal = await createReadyOrder({
          customer: localActors.customers[0],
          restaurant: localActors.restaurants[0],
          delivery: originLocal,
        });
        const fLocal = await pollFor(async () => {
          const list = await getOffers(rLocal);
          return list.find((o) => o.order_id === oLocal.id) ?? null;
        });
        if (!fLocal) throw new Error('local overdue offer not created');

        // Backdate expires_at while leaving status PENDING to simulate timeout job not having run yet.
        await pgPool.query(
          `UPDATE offers SET expires_at = NOW() - INTERVAL '2 seconds' WHERE id = $1 AND status = 'PENDING'`,
          [fLocal.offer_id],
        );
        const latePendingRes = await acceptOfferReq(rLocal.id, fLocal.offer_id, rLocal.token);
        if (latePendingRes.status !== 409 || latePendingRes.body?.error?.code !== 'OFFER_EXPIRED') {
          throw new Error(`overdue PENDING accept expected 409 OFFER_EXPIRED, got ${latePendingRes.status}: ${latePendingRes.rawText}`);
        }
        assertErrorEnvelope(latePendingRes.body, 'overdue PENDING accept');
        const checkDb = await pgPool.query(
          'SELECT o.rider_id, r.active_load FROM orders o JOIN riders r ON r.id = $2 WHERE o.id = $1',
          [oLocal.id, rLocal.id],
        );
        if (checkDb.rows[0].rider_id !== null || checkDb.rows[0].active_load !== 0) {
          throw new Error(`overdue PENDING mutated DB: ${JSON.stringify(checkDb.rows[0])}`);
        }
      }

      const origin = { lat: 26.8467, lng: 80.9462 }; // Lucknow
      const actors = await createActors({
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: origin,
        rider_capacity: 2,
      });
      const [rider1, rider2] = actors.riders;
      const restaurant = actors.restaurants[0];
      const customer = actors.customers[0];

      await trackAndPingRider(rider1, { lat: origin.lat + 0.001, lng: origin.lng });
      await trackAndPingRider(rider2, { lat: origin.lat + 0.008, lng: origin.lng });

      const order = await createReadyOrder({ customer, restaurant, delivery: origin });
      const firstOffer = await pollFor(async () => {
        const list = await getOffers(rider1);
        return list.find((o) => o.order_id === order.id) ?? null;
      });
      if (!firstOffer) throw new Error('rider1 did not receive initial offer');

      // Wait for real 30s timeout and rotation to rider2.
      const secondOffer = await pollFor(
        async () => {
          const list = await getOffers(rider2);
          return list.find((o) => o.order_id === order.id) ?? null;
        },
        { timeoutMs: 42_000, intervalMs: 500 },
      );
      if (!secondOffer) throw new Error('offer did not rotate to rider2 after 30s timeout');

      const lateRes = await acceptOfferReq(rider1.id, firstOffer.offer_id, rider1.token);
      if (lateRes.status !== 409 || lateRes.body?.error?.code !== 'OFFER_EXPIRED') {
        throw new Error(`late accept expected 409 OFFER_EXPIRED, got ${lateRes.status}: ${lateRes.rawText}`);
      }
      assertErrorEnvelope(lateRes.body, 'late accept after 30s');

      return `overdue_pending=409 OFFER_EXPIRED, after_30s=409 OFFER_EXPIRED`;
    });

    // 5. Accept racing a cancel (Bhopal)
    await runCheck('Accept racing a cancel leaves consistent state and active_load=0', async () => {
      const origin = { lat: 23.2599, lng: 77.4126 };
      const actors = await createActors({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: origin,
        rider_capacity: 2,
      });
      const rider = actors.riders[0];
      const restaurant = actors.restaurants[0];
      const customer = actors.customers[0];

      await trackAndPingRider(rider, { lat: origin.lat + 0.001, lng: origin.lng });

      let cancelWonCount = 0;
      let acceptWonCount = 0;

      for (let i = 0; i < 5; i += 1) {
        const order = await createReadyOrder({ customer, restaurant, delivery: origin });
        const offer = await pollFor(async () => {
          const list = await getOffers(rider);
          return list.find((o) => o.order_id === order.id) ?? null;
        });
        if (!offer) throw new Error(`race iteration ${i}: rider did not receive offer`);

        const [acceptRes, cancelRes] = await Promise.all([
          acceptOfferReq(rider.id, offer.offer_id, rider.token),
          request('POST', `/api/orders/${order.id}/status`, {
            token: adminToken,
            body: { status: 'CANCELLED', reason: `Accept-cancel race ${i}` },
          }),
        ]);

        if (cancelRes.status !== 200 || cancelRes.body?.status !== 'CANCELLED') {
          throw new Error(`race ${i}: cancel failed (${cancelRes.status} ${cancelRes.rawText})`);
        }

        if (acceptRes.status === 200) {
          acceptWonCount += 1;
        } else if (
          acceptRes.status === 409 &&
          (acceptRes.body?.error?.code === 'ORDER_UNAVAILABLE' ||
            acceptRes.body?.error?.code === 'OFFER_EXPIRED')
        ) {
          cancelWonCount += 1;
        } else {
          throw new Error(`race ${i}: unexpected accept response ${acceptRes.status}: ${acceptRes.rawText}`);
        }
      }

      if (pgPool) {
        const { rows } = await pgPool.query('SELECT active_load FROM riders WHERE id = $1', [rider.id]);
        if (rows[0].active_load !== 0) {
          throw new Error(`expected rider active_load=0 after 5 races, got ${rows[0].active_load}`);
        }
      }

      return `5 races ok (accept_first=${acceptWonCount}, cancel_first=${cancelWonCount}), active_load=0`;
    });

    // 6. Many orders and riders accepting at once (Visakhapatnam)
    await runCheck('20 parallel orders across 6 riders (cap 2) accepting concurrently obey invariants', async () => {
      const origin = { lat: 17.6868, lng: 83.2185 };
      const riderCount = 6;
      const capacity = 2;
      const orderCount = 20;
      const maxSlots = riderCount * capacity;

      const actors = await createActors({
        riders: riderCount,
        restaurants: 1,
        customers: 1,
        near: origin,
        rider_capacity: capacity,
      });
      const restaurant = actors.restaurants[0];
      const customer = actors.customers[0];

      for (let i = 0; i < actors.riders.length; i += 1) {
        await trackAndPingRider(actors.riders[i], {
          lat: origin.lat + 0.0015 * (i + 1),
          lng: origin.lng,
        });
      }

      const orders = await Promise.all(
        Array.from({ length: orderCount }, () =>
          createReadyOrder({ customer, restaurant, delivery: origin }),
        ),
      );
      const orderIdSet = new Set(orders.map((o) => o.id));

      // Wait until all 12 rider slots have pending offers.
      await pollFor(
        async () => {
          const perRider = await Promise.all(actors.riders.map((r) => getOffers(r)));
          const total = perRider.reduce(
            (sum, list) => sum + list.filter((o) => orderIdSet.has(o.order_id)).length,
            0,
          );
          return total >= maxSlots ? perRider : null;
        },
        { timeoutMs: 18_000, intervalMs: 300 },
      );

      // Accept every offered order simultaneously across all 6 riders.
      const offersPerRider = await Promise.all(actors.riders.map((r) => getOffers(r)));
      const acceptTasks = [];
      for (let i = 0; i < actors.riders.length; i += 1) {
        const rider = actors.riders[i];
        for (const o of offersPerRider[i]) {
          if (orderIdSet.has(o.order_id)) {
            acceptTasks.push(
              acceptOfferReq(rider.id, o.offer_id, rider.token).then((res) => ({
                riderId: rider.id,
                orderId: o.order_id,
                res,
              })),
            );
          }
        }
      }

      const acceptResults = await Promise.all(acceptTasks);
      const acceptedByOrder = new Map();
      const acceptedCountByRider = new Map();

      for (const item of acceptResults) {
        if (item.res.status !== 200) {
          throw new Error(`unexpected accept failure for order ${item.orderId}: ${item.res.status} ${item.res.rawText}`);
        }
        if (acceptedByOrder.has(item.orderId)) {
          throw new Error(`order ${item.orderId} accepted by two riders`);
        }
        acceptedByOrder.set(item.orderId, item.riderId);
        acceptedCountByRider.set(item.riderId, (acceptedCountByRider.get(item.riderId) ?? 0) + 1);
      }

      if (acceptedByOrder.size !== maxSlots) {
        throw new Error(`expected ${maxSlots} accepted orders, got ${acceptedByOrder.size}`);
      }

      for (const [riderId, count] of acceptedCountByRider.entries()) {
        if (count > capacity) {
          throw new Error(`rider ${riderId} accepted ${count} > capacity ${capacity}`);
        }
      }

      if (pgPool) {
        const riderIds = actors.riders.map((r) => r.id);
        const orderIds = [...orderIdSet];
        const [{ rows: dbRiders }, { rows: dbDupOffers }] = await Promise.all([
          pgPool.query('SELECT id, capacity, active_load FROM riders WHERE id = ANY($1::uuid[])', [riderIds]),
          pgPool.query(
            `SELECT order_id, COUNT(*)::int AS cnt
             FROM offers
             WHERE order_id = ANY($1::uuid[])
               AND status = 'ACCEPTED'
             GROUP BY order_id
             HAVING COUNT(*) > 1`,
            [orderIds],
          ),
        ]);
        if (dbDupOffers.length > 0) {
          throw new Error(`duplicate ACCEPTED offers in DB: ${JSON.stringify(dbDupOffers)}`);
        }
        for (const r of dbRiders) {
          if (r.active_load > r.capacity) {
            throw new Error(`rider ${r.id} active_load ${r.active_load} > capacity ${r.capacity}`);
          }
          const expected = acceptedCountByRider.get(r.id) ?? 0;
          if (r.active_load !== expected) {
            throw new Error(`rider ${r.id} DB active_load=${r.active_load} != expected ${expected}`);
          }
        }
      }

      return `${acceptedByOrder.size}/${maxSlots} orders accepted, 1 rider/order, max active_load=${capacity}`;
    });

    // 7. A freed slot lets a waiting order be offered (Kochi)
    await runCheck('Freed slot after DELIVERED lets a waiting order be offered', async () => {
      const origin = { lat: 9.9312, lng: 76.2673 };
      const actors = await createActors({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: origin,
        rider_capacity: 1,
      });
      const rider = actors.riders[0];
      const restaurant = actors.restaurants[0];
      const customer = actors.customers[0];

      await trackAndPingRider(rider, { lat: origin.lat + 0.001, lng: origin.lng });

      const order1 = await createReadyOrder({ customer, restaurant, delivery: origin });
      const order2 = await createReadyOrder({ customer, restaurant, delivery: origin });
      const pairIds = new Set([order1.id, order2.id]);

      const firstOffer = await pollFor(async () => {
        const list = await getOffers(rider);
        return list.find((o) => pairIds.has(o.order_id)) ?? null;
      });
      if (!firstOffer) throw new Error('rider did not receive first offer');

      const firstOrderId = firstOffer.order_id;
      const waitingOrderId = firstOrderId === order1.id ? order2.id : order1.id;

      const acc1 = await acceptOfferReq(rider.id, firstOffer.offer_id, rider.token);
      if (acc1.status !== 200) throw new Error(`first accept failed: ${acc1.status} ${acc1.rawText}`);

      // Rider is at capacity 1/1; waiting order must not be offered yet.
      await sleep(1_500);
      const whileFull = await getOffers(rider);
      if (whileFull.some((o) => o.order_id === waitingOrderId)) {
        throw new Error('waiting order was offered while rider was at capacity');
      }

      // Deliver first order to free the slot.
      await request('POST', `/api/orders/${firstOrderId}/status`, {
        token: rider.token,
        body: { status: 'PICKED_UP' },
      });
      const del1 = await request('POST', `/api/orders/${firstOrderId}/status`, {
        token: rider.token,
        body: { status: 'DELIVERED' },
      });
      if (del1.status !== 200) throw new Error(`first delivery failed: ${del1.status} ${del1.rawText}`);

      // Waiting order should now be offered within the retry cycle (~5s).
      const secondOffer = await pollFor(
        async () => {
          const list = await getOffers(rider);
          return list.find((o) => o.order_id === waitingOrderId) ?? null;
        },
        { timeoutMs: 12_000, intervalMs: 300 },
      );
      if (!secondOffer) throw new Error('waiting order was not offered after slot was freed');

      const acc2 = await acceptOfferReq(rider.id, secondOffer.offer_id, rider.token);
      if (acc2.status !== 200) throw new Error(`second accept failed: ${acc2.status} ${acc2.rawText}`);
      await request('POST', `/api/orders/${waitingOrderId}/status`, {
        token: rider.token,
        body: { status: 'PICKED_UP' },
      });
      await request('POST', `/api/orders/${waitingOrderId}/status`, {
        token: rider.token,
        body: { status: 'DELIVERED' },
      });

      return `first=${firstOrderId} delivered -> waiting=${waitingOrderId} offered & delivered`;
    });

    const passedCount = results.filter((r) => r.passed).length;
    console.log(`\nSummary: ${passedCount}/${results.length} passed`);
    if (passedCount !== results.length) {
      process.exitCode = 1;
    }
  } finally {
    stopPinger();

    for (const orderId of createdOrderIds) {
      await request('POST', `/api/orders/${orderId}/status`, {
        token: adminToken,
        body: { status: 'CANCELLED', reason: 'test-accept cleanup' },
      }).catch(() => {});
    }

    if (redisModule && storeModule && cleanupRiderIds.size > 0) {
      try {
        await redisModule.ensureRedisConnected();
        const ids = [...cleanupRiderIds];
        const multi = redisModule.redis.multi();
        multi.zrem(storeModule.RIDERS_GEO_KEY, ...ids);
        multi.del(...ids.map((id) => storeModule.riderLastSeenKey(id)));
        await multi.exec();
      } catch {
        // Ignore cleanup errors if Redis is unavailable.
      }
      await redisModule.closeRedis().catch(() => {});
    }

    if (pgPool) {
      await pgPool.end().catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error('Unexpected test runner error:', err.message);
  process.exit(1);
});
