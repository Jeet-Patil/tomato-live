import 'dotenv/config';
import { createHmac, randomUUID } from 'node:crypto';

const rawBaseUrl = process.argv[2] || process.env.BASE_URL || 'http://127.0.0.1:3000';
const BASE_URL = rawBaseUrl.replace(/\/+$/, '');
const isLocalTarget = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(BASE_URL);
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
  console.log(`Running dispatch tests against ${BASE_URL}`);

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

  // Keep active test riders pinging well within the 60s TTL.
  const trackedPings = []; // { riderId, token, lat, lng }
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

  async function createPaidAcceptedOrder({ customer, restaurant, delivery }) {
    const orderRes = await request('POST', '/api/orders', {
      token: customer.token,
      headers: { 'Idempotency-Key': `disp-test-${randomUUID()}` },
      body: {
        restaurant_id: restaurant.id,
        items: [{ name: 'Dispatch Item', quantity: 1, price: 100 }],
        delivery_location: delivery,
      },
    });
    if (orderRes.status !== 201) {
      throw new Error(`Create order failed: HTTP ${orderRes.status} ${orderRes.rawText}`);
    }
    const order = orderRes.body;
    createdOrderIds.push(order.id);

    const raw = JSON.stringify({
      id: `evt_disp_${randomUUID()}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: 100 },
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

    return order;
  }

  async function markReady(orderId, restaurantToken) {
    const res = await request('POST', `/api/orders/${orderId}/status`, {
      token: restaurantToken,
      body: { status: 'READY' },
    });
    if (res.status !== 200) {
      throw new Error(`READY transition failed for ${orderId}: HTTP ${res.status} ${res.rawText}`);
    }
    return res.body;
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

  async function pollFor(fn, { timeoutMs = 10_000, intervalMs = 250 } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await fn();
      if (value) return value;
      await sleep(intervalMs);
    }
    return null;
  }

  let redisModule = null;
  let storeModule = null;
  let pgPool = null;

  try {
    if (isLocalTarget && process.env.REDIS_URL) {
      redisModule = await import('../src/db/redis.js');
      storeModule = await import('../src/modules/riders/riderLocation.store.js');
    }
    if (isLocalTarget && process.env.DATABASE_URL) {
      const { default: pg } = await import('pg');
      pgPool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    }

    startPinger();

    // Case 2 actor created early so on remote targets it can age out >60s if needed.
    const offlineOrigin = { lat: 18.5204, lng: 73.8567 }; // Pune
    const offlineActors = await createActors({
      riders: 2,
      restaurants: 1,
      customers: 1,
      near: offlineOrigin,
      rider_capacity: 2,
    });
    const offlineRider = offlineActors.riders[0];
    const outOfRadiusRider = offlineActors.riders[1];
    const offlineCreatedAt = Date.now();
    await trackAndPingRider(outOfRadiusRider, { lat: offlineOrigin.lat + 0.065, lng: offlineOrigin.lng }); // ~7.2 km away

    // 1. Nearest rider gets the offer (Mumbai)
    await runCheck('Nearest rider gets the offer', async () => {
      const origin = { lat: 19.076, lng: 72.8777 };
      const actors = await createActors({
        riders: 3,
        restaurants: 1,
        customers: 1,
        near: origin,
        rider_capacity: 2,
      });
      const [nearRider, midRider, farRider] = actors.riders;
      const restaurant = actors.restaurants[0];
      const customer = actors.customers[0];

      await trackAndPingRider(nearRider, { lat: origin.lat + 0.003, lng: origin.lng }); // ~0.33 km
      await trackAndPingRider(midRider, { lat: origin.lat + 0.011, lng: origin.lng });  // ~1.22 km
      await trackAndPingRider(farRider, { lat: origin.lat + 0.031, lng: origin.lng });  // ~3.45 km

      const order = await createPaidAcceptedOrder({ customer, restaurant, delivery: origin });
      await markReady(order.id, restaurant.token);

      const nearOffer = await pollFor(async () => {
        const offers = await getOffers(nearRider);
        return offers.find((o) => o.order_id === order.id) ?? null;
      });
      if (!nearOffer) {
        throw new Error(`nearest rider ${nearRider.id} did not receive offer for order ${order.id}`);
      }

      const [midOffers, farOffers] = await Promise.all([getOffers(midRider), getOffers(farRider)]);
      if (midOffers.some((o) => o.order_id === order.id) || farOffers.some((o) => o.order_id === order.id)) {
        throw new Error('non-nearest rider also received an offer for the same order');
      }

      return `order_id=${order.id}, offered_to=${nearRider.id}`;
    });

    // 3. After 30s timeout, offer moves to the next rider (Hyderabad)
    await runCheck('After 30s timeout, offer moves to the next rider (and expired offer disappears from GET)', async () => {
      const origin = { lat: 17.385, lng: 78.4867 };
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

      await trackAndPingRider(rider1, { lat: origin.lat + 0.002, lng: origin.lng }); // ~0.22 km
      await trackAndPingRider(rider2, { lat: origin.lat + 0.009, lng: origin.lng }); // ~1.00 km

      const order = await createPaidAcceptedOrder({ customer, restaurant, delivery: origin });
      await markReady(order.id, restaurant.token);

      const firstOffer = await pollFor(async () => {
        const offers = await getOffers(rider1);
        return offers.find((o) => o.order_id === order.id) ?? null;
      });
      if (!firstOffer) {
        throw new Error(`rider1 ${rider1.id} did not receive initial offer for order ${order.id}`);
      }

      const secondOffer = await pollFor(
        async () => {
          const offers = await getOffers(rider2);
          return offers.find((o) => o.order_id === order.id) ?? null;
        },
        { timeoutMs: 42_000, intervalMs: 500 },
      );
      if (!secondOffer) {
        throw new Error(`rider2 ${rider2.id} did not receive offer after 30s timeout for order ${order.id}`);
      }
      if (secondOffer.offer_id === firstOffer.offer_id) {
        throw new Error('expected a new offer_id after timeout');
      }

      const rider1OffersAfter = await getOffers(rider1);
      if (rider1OffersAfter.some((o) => o.order_id === order.id || o.offer_id === firstOffer.offer_id)) {
        throw new Error('expired offer still returned by GET /api/riders/:id/offers');
      }

      if (pgPool) {
        const { rows } = await pgPool.query('SELECT status FROM offers WHERE id = $1', [firstOffer.offer_id]);
        if (rows[0]?.status !== 'EXPIRED') {
          throw new Error(`expected first offer status EXPIRED in DB, got ${rows[0]?.status}`);
        }
      }

      return `first=${firstOffer.offer_id} -> expired -> second=${secondOffer.offer_id}`;
    });

    // 4. Late-arriving rider gets a waiting order (Chennai)
    await runCheck('Late-arriving rider gets a waiting order', async () => {
      const origin = { lat: 13.0827, lng: 80.2707 };
      const baseActors = await createActors({
        riders: 0,
        restaurants: 1,
        customers: 1,
        near: origin,
      });
      const restaurant = baseActors.restaurants[0];
      const customer = baseActors.customers[0];

      const order = await createPaidAcceptedOrder({ customer, restaurant, delivery: origin });
      await markReady(order.id, restaurant.token);

      // Confirm the order waits with no riders available, then bring a rider online.
      await sleep(1_500);

      const lateActors = await createActors({
        riders: 1,
        restaurants: 0,
        customers: 0,
        near: origin,
        rider_capacity: 2,
      });
      const lateRider = lateActors.riders[0];
      await trackAndPingRider(lateRider, { lat: origin.lat + 0.002, lng: origin.lng });

      const offer = await pollFor(
        async () => {
          const offers = await getOffers(lateRider);
          return offers.find((o) => o.order_id === order.id) ?? null;
        },
        { timeoutMs: 12_000, intervalMs: 300 },
      );
      if (!offer) {
        throw new Error(`late rider ${lateRider.id} did not receive waiting order ${order.id}`);
      }

      return `order_id=${order.id}, offered_to_late_rider=${lateRider.id}`;
    });

    // 2. Offline and out-of-radius riders don't get the offer (Pune)
    await runCheck('Offline and out-of-radius riders do not get the offer', async () => {
      if (redisModule && storeModule) {
        await redisModule.ensureRedisConnected();
        await redisModule.redis.del(storeModule.riderLastSeenKey(offlineRider.id));
      } else {
        const remainingMs = offlineCreatedAt + 62_000 - Date.now();
        if (remainingMs > 0) {
          await sleep(remainingMs);
        }
      }

      const restaurant = offlineActors.restaurants[0];
      const customer = offlineActors.customers[0];
      const order = await createPaidAcceptedOrder({ customer, restaurant, delivery: offlineOrigin });
      await markReady(order.id, restaurant.token);

      await sleep(2_500);

      const [offlineOffers, farOffers] = await Promise.all([
        getOffers(offlineRider),
        getOffers(outOfRadiusRider),
      ]);
      if (offlineOffers.some((o) => o.order_id === order.id)) {
        throw new Error('offline rider received an offer');
      }
      if (farOffers.some((o) => o.order_id === order.id)) {
        throw new Error('out-of-radius rider received an offer');
      }

      return `neither offline (${offlineRider.id}) nor ~7.2km (${outOfRadiusRider.id}) received offer`;
    });

    // 5. Many parallel READY orders never exceed 1 pending offer per order or capacity per rider (Kolkata)
    await runCheck('16 parallel READY orders respect 1 pending offer/order and capacity/rider', async () => {
      const origin = { lat: 22.5726, lng: 88.3639 };
      const riderCount = 4;
      const capacity = 2;
      const orderCount = 16;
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
          lat: origin.lat + 0.002 * (i + 1),
          lng: origin.lng,
        });
      }

      const orders = await Promise.all(
        Array.from({ length: orderCount }, () =>
          createPaidAcceptedOrder({ customer, restaurant, delivery: origin }),
        ),
      );
      const orderIdSet = new Set(orders.map((o) => o.id));

      // Transition all 16 orders to READY concurrently.
      await Promise.all(orders.map((o) => markReady(o.id, restaurant.token)));

      const settledOffers = await pollFor(
        async () => {
          const perRider = await Promise.all(actors.riders.map((r) => getOffers(r)));
          const total = perRider.reduce(
            (sum, list) => sum + list.filter((o) => orderIdSet.has(o.order_id)).length,
            0,
          );
          return total >= maxSlots ? perRider : null;
        },
        { timeoutMs: 15_000, intervalMs: 300 },
      );

      // Give any concurrent retries a brief moment to settle, then re-read.
      await sleep(1_500);
      const finalPerRider = await Promise.all(actors.riders.map((r) => getOffers(r)));

      const seenOrders = new Map();
      let totalPending = 0;
      for (let i = 0; i < actors.riders.length; i += 1) {
        const rider = actors.riders[i];
        const relevant = finalPerRider[i].filter((o) => orderIdSet.has(o.order_id));
        if (relevant.length > capacity) {
          throw new Error(`rider ${rider.id} exceeded capacity: ${relevant.length} > ${capacity}`);
        }
        for (const o of relevant) {
          if (seenOrders.has(o.order_id)) {
            throw new Error(`order ${o.order_id} offered to multiple riders: ${seenOrders.get(o.order_id)} and ${rider.id}`);
          }
          seenOrders.set(o.order_id, rider.id);
        }
        totalPending += relevant.length;
      }

      if (!settledOffers || totalPending !== maxSlots) {
        throw new Error(`expected ${maxSlots} pending offers across ${riderCount} riders, got ${totalPending}`);
      }

      if (pgPool) {
        const orderIds = [...orderIdSet];
        const dupRes = await pgPool.query(
          `SELECT order_id, COUNT(*)::int AS cnt
           FROM offers
           WHERE order_id = ANY($1::uuid[])
             AND status = 'PENDING'
             AND expires_at > NOW()
           GROUP BY order_id
           HAVING COUNT(*) > 1`,
          [orderIds],
        );
        if (dupRes.rowCount > 0) {
          throw new Error(`DB has duplicate pending offers: ${JSON.stringify(dupRes.rows)}`);
        }
      }

      return `${orderCount} parallel READY orders -> ${totalPending}/${maxSlots} slots filled, max ${capacity}/rider, 1 offer/order`;
    });

    // 6. Orders READY for >1 hour stop retrying and are excluded from recovery (local DB check)
    await runCheck('Orders READY for >1 hour stop retrying and are excluded from recovery', async () => {
      if (!pgPool) {
        return 'skipped local >1h cutoff check for remote target';
      }

      const { dispatchOrder, recoverPendingDispatch } = await import(
        '../src/modules/dispatch/dispatch.service.js'
      );

      const origin = { lat: 23.0225, lng: 72.5714 }; // Ahmedabad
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

      const order = await createPaidAcceptedOrder({ customer, restaurant, delivery: origin });
      await pgPool.query(
        `UPDATE orders
         SET status = 'READY',
             ready_at = NOW() - INTERVAL '61 minutes',
             updated_at = NOW()
         WHERE id = $1`,
        [order.id],
      );

      const dispatchRes = await dispatchOrder(order.id);
      if (dispatchRes.action !== 'noop' || dispatchRes.reason !== 'DISPATCH_WINDOW_EXPIRED') {
        throw new Error(`expected noop DISPATCH_WINDOW_EXPIRED, got ${JSON.stringify(dispatchRes)}`);
      }

      const riderOffers = await getOffers(rider);
      if (riderOffers.some((o) => o.order_id === order.id)) {
        throw new Error('stale >1h order was unexpectedly offered to a rider');
      }

      // Check recovery does not count or queue an order READY for >1 hour.
      await recoverPendingDispatch({ isStartup: false });
      const stillNoOffers = await getOffers(rider);
      if (stillNoOffers.some((o) => o.order_id === order.id)) {
        throw new Error('recovery sweep unexpectedly queued stale >1h order');
      }

      // Directly verify the >1h exclusion in the has_waiting query using only this order id.
      const waitingCheck = await pgPool.query(
        `SELECT EXISTS (
           SELECT 1
           FROM orders
           WHERE id = $1
             AND status = 'READY'
             AND rider_id IS NULL
             AND COALESCE(ready_at, created_at) >= NOW() - INTERVAL '3600 seconds'
         ) AS would_wait`,
        [order.id],
      );
      if (waitingCheck.rows[0]?.would_wait !== false) {
        throw new Error('expected >1h order to evaluate would_wait=false');
      }

      return `order_id=${order.id} returned ${dispatchRes.reason}, not re-queued by recovery`;
    });

    const passedCount = results.filter((r) => r.passed).length;
    console.log(`\nSummary: ${passedCount}/${results.length} passed`);
    if (passedCount !== results.length) {
      process.exitCode = 1;
    }
  } finally {
    stopPinger();

    // Cancel all created test orders so no dangling READY orders remain.
    for (const orderId of createdOrderIds) {
      await request('POST', `/api/orders/${orderId}/status`, {
        token: adminToken,
        body: { status: 'CANCELLED', reason: 'test-dispatch cleanup' },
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

    if (isLocalTarget && process.env.DATABASE_URL) {
      const [{ closePostgres }, { closeDispatchQueue }] = await Promise.all([
        import('../src/db/postgres.js'),
        import('../src/modules/dispatch/queue.js'),
      ]);
      await Promise.allSettled([closeDispatchQueue(), closePostgres()]);
    }
  }
}

main().catch((err) => {
  console.error('Unexpected test runner error:', err.message);
  process.exit(1);
});
