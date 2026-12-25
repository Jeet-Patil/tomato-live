import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { QueueEvents } from 'bullmq';
import Redis from 'ioredis';
import pg from 'pg';

const rawBaseUrl = process.argv[2] || process.env.BASE_URL || 'http://127.0.0.1:3000';
const BASE_URL = rawBaseUrl.replace(/\/+$/, '');
const isLocalTarget = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(BASE_URL);

const EXPECTED_ORDER_KEYS = [
  'id',
  'status',
  'total',
  'payment_status',
  'customer_id',
  'restaurant_id',
  'rider_id',
  'items',
  'delivery_location',
  'created_at',
  'updated_at',
];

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

function assertOrderShape(order, label) {
  if (!order || typeof order !== 'object') {
    throw new Error(`${label}: response is not an object`);
  }
  for (const key of EXPECTED_ORDER_KEYS) {
    if (!(key in order)) {
      throw new Error(`${label}: missing order key "${key}"`);
    }
  }
  if (typeof order.total !== 'number' || !Number.isFinite(order.total)) {
    throw new Error(`${label}: expected total to be a finite number, got ${typeof order.total}`);
  }
}

async function request(method, path, { token, headers = {}, body } = {}) {
  const reqHeaders = { ...headers };
  if (token) {
    reqHeaders.Authorization = `Bearer ${token}`;
  }
  let payload;
  if (body !== undefined) {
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
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is required in environment');
  }
  const adminEmail = process.env.SEED_ADMIN_EMAIL || 'admin@tomato.local';
  const adminPassword = process.env.SEED_ADMIN_PASSWORD;
  if (!adminPassword) {
    throw new Error('SEED_ADMIN_PASSWORD is required in environment');
  }

  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  let queueEvents = null;
  let queueEventsConn = null;

  try {
    console.log(`Running order status tests against ${BASE_URL}`);

    // Log in as seeded admin (never print credentials or tokens).
    const adminLoginRes = await request('POST', '/api/auth/login', {
      body: {
        email: adminEmail,
        password: adminPassword,
      },
    });
    if (adminLoginRes.status !== 200 || !adminLoginRes.body?.token) {
      throw new Error(`Admin login failed: HTTP ${adminLoginRes.status}`);
    }
    const adminToken = adminLoginRes.body.token;

    // Create fresh eval actors strictly for this test run.
    const actorsRes = await request('POST', '/api/eval/actors', {
      body: {
        riders: 2,
        restaurants: 2,
        customers: 2,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      },
    });
    if (actorsRes.status !== 201) {
      throw new Error(`Failed to create eval actors: HTTP ${actorsRes.status} ${actorsRes.rawText}`);
    }

    const restA = actorsRes.body.restaurants[0];
    const restB = actorsRes.body.restaurants[1];
    const custA = actorsRes.body.customers[0];
    const custB = actorsRes.body.customers[1];
    const riderA = actorsRes.body.riders[0];
    const riderB = actorsRes.body.riders[1];

    const createdOrderIds = new Set();

    async function createOrderForTest(restaurant = restA, customer = custA) {
      const res = await request('POST', '/api/orders', {
        token: customer.token,
        headers: { 'Idempotency-Key': `status-test-${randomUUID()}` },
        body: {
          restaurant_id: restaurant.id,
          items: [{ name: 'Paneer Roll', quantity: 1, price: 150.25 }],
          delivery_location: { lat: 12.975, lng: 77.599 },
        },
      });
      if (res.status !== 201) {
        throw new Error(`Failed to create test order: HTTP ${res.status} ${res.rawText}`);
      }
      createdOrderIds.add(res.body.id);
      return res.body;
    }

    async function setOrderPayment(orderId, paymentStatus) {
      if (!createdOrderIds.has(orderId)) throw new Error('Refusing to modify non-test order');
      await pool.query(
        'UPDATE orders SET payment_status = $1, updated_at = NOW() WHERE id = $2',
        [paymentStatus, orderId],
      );
    }

    async function assignRider(orderId, riderId, activeLoad) {
      if (!createdOrderIds.has(orderId)) throw new Error('Refusing to modify non-test order');
      if (riderId !== riderA.id && riderId !== riderB.id) {
        throw new Error('Refusing to modify non-test rider');
      }
      await pool.query(
        'UPDATE orders SET rider_id = $1, updated_at = NOW() WHERE id = $2',
        [riderId, orderId],
      );
      await pool.query(
        'UPDATE riders SET active_load = $1, updated_at = NOW() WHERE id = $2',
        [activeLoad, riderId],
      );
    }

    async function getRiderLoad(riderId) {
      const { rows } = await pool.query('SELECT active_load FROM riders WHERE id = $1', [riderId]);
      return rows[0].active_load;
    }

    async function postStatus(orderId, token, status, reason) {
      const body = reason === undefined ? { status } : { status, reason };
      return request('POST', `/api/orders/${orderId}/status`, { token, body });
    }

    // Set up BullMQ QueueEvents listener before READY tests when running locally.
    const addedJobIds = new Set();
    if (isLocalTarget && process.env.REDIS_URL) {
      queueEventsConn = new Redis(process.env.REDIS_URL, {
        maxRetriesPerRequest: null,
      });
      queueEvents = new QueueEvents('dispatch', { connection: queueEventsConn });
      queueEvents.on('added', ({ jobId }) => {
        if (jobId) addedJobIds.add(jobId);
      });
      await queueEvents.waitUntilReady();
    }

    let happyOrderId = null;

    await runCheck('Full happy path (PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED) & active_load release', async () => {
      const order = await createOrderForTest();
      happyOrderId = order.id;

      await setOrderPayment(order.id, 'SUCCEEDED');

      const accepted = await postStatus(order.id, restA.token, 'ACCEPTED', 'Kitchen confirmed');
      if (accepted.status !== 200 || accepted.body.status !== 'ACCEPTED') {
        throw new Error(`ACCEPTED failed: ${accepted.status} ${accepted.rawText}`);
      }
      assertOrderShape(accepted.body, 'ACCEPTED');

      const ready = await postStatus(order.id, restA.token, 'READY', 'Packed and ready');
      if (ready.status !== 200 || ready.body.status !== 'READY') {
        throw new Error(`READY failed: ${ready.status} ${ready.rawText}`);
      }
      assertOrderShape(ready.body, 'READY');

      // Admin cannot mark PICKED_UP before a rider is assigned.
      const noRiderPickup = await postStatus(order.id, adminToken, 'PICKED_UP', 'Premature pickup');
      if (noRiderPickup.status !== 409 || noRiderPickup.body?.error?.code !== 'ILLEGAL_TRANSITION') {
        throw new Error(`expected 409 ILLEGAL_TRANSITION without rider, got ${noRiderPickup.status} ${noRiderPickup.rawText}`);
      }

      // Simulate rider assignment with active_load = 1.
      await assignRider(order.id, riderA.id, 1);

      const pickedUp = await postStatus(order.id, riderA.token, 'PICKED_UP', 'Picked up from kitchen');
      if (pickedUp.status !== 200 || pickedUp.body.status !== 'PICKED_UP') {
        throw new Error(`PICKED_UP failed: ${pickedUp.status} ${pickedUp.rawText}`);
      }
      assertOrderShape(pickedUp.body, 'PICKED_UP');

      const delivered = await postStatus(order.id, riderA.token, 'DELIVERED', 'Handed to customer');
      if (delivered.status !== 200 || delivered.body.status !== 'DELIVERED') {
        throw new Error(`DELIVERED failed: ${delivered.status} ${delivered.rawText}`);
      }
      assertOrderShape(delivered.body, 'DELIVERED');

      const getRes = await request('GET', `/api/orders/${order.id}`, { token: custA.token });
      if (getRes.status !== 200 || getRes.body.status !== 'DELIVERED') {
        throw new Error(`GET mismatch: ${getRes.status} ${getRes.rawText}`);
      }

      const loadAfter = await getRiderLoad(riderA.id);
      if (loadAfter !== 0) {
        throw new Error(`expected rider active_load=0 after DELIVERED, got ${loadAfter}`);
      }

      const { rows: tsRows } = await pool.query(
        'SELECT accepted_at, ready_at, picked_up_at, delivered_at, cancelled_at FROM orders WHERE id = $1',
        [order.id],
      );
      const ts = tsRows[0];
      if (!ts.accepted_at || !ts.ready_at || !ts.picked_up_at || !ts.delivered_at || ts.cancelled_at) {
        throw new Error(`lifecycle timestamps invalid: ${JSON.stringify(ts)}`);
      }

      const { rows: events } = await pool.query(
        'SELECT from_status, to_status, actor_role, metadata FROM order_events WHERE order_id = $1 ORDER BY created_at ASC',
        [order.id],
      );
      const trail = events.map((e) => `${e.from_status ?? 'NULL'}->${e.to_status}`).join(',');
      if (trail !== 'NULL->PLACED,PLACED->ACCEPTED,ACCEPTED->READY,READY->PICKED_UP,PICKED_UP->DELIVERED') {
        throw new Error(`unexpected event trail: ${trail}`);
      }
      if (events[4].metadata?.reason !== 'Handed to customer') {
        throw new Error(`expected reason in order_events metadata, got ${JSON.stringify(events[4].metadata)}`);
      }

      return `order_id=${order.id}, events=5, active_load=0`;
    });

    await runCheck('READY queues dispatch job in BullMQ', async () => {
      if (!isLocalTarget || !queueEvents) {
        return `skipped local QueueEvents check for remote target (READY returned 200 for order_id=${happyOrderId})`;
      }
      const matchesOrderJob = (jobId) =>
        jobId === happyOrderId || jobId.startsWith(`dispatch-${happyOrderId}-`);
      const deadline = Date.now() + 3000;
      while (![...addedJobIds].some(matchesOrderJob) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const matched = [...addedJobIds].find(matchesOrderJob);
      if (!matched) {
        throw new Error(`did not observe BullMQ dispatch job added for order ${happyOrderId}`);
      }
      return `jobId=${matched} observed on queue "dispatch"`;
    });

    await runCheck('Accept before payment returns 409 PAYMENT_REQUIRED', async () => {
      const order = await createOrderForTest();
      const res = await postStatus(order.id, restA.token, 'ACCEPTED');
      if (res.status !== 409) {
        throw new Error(`expected 409, got ${res.status}: ${res.rawText}`);
      }
      assertErrorEnvelope(res.body, 'PAYMENT_REQUIRED');
      if (res.body.error.code !== 'PAYMENT_REQUIRED') {
        throw new Error(`expected code PAYMENT_REQUIRED, got ${res.body.error.code}`);
      }
      return `code=${res.body.error.code}`;
    });

    await runCheck('Skipped and backward moves return 409 ILLEGAL_TRANSITION', async () => {
      const placed = await createOrderForTest();
      for (const bad of ['READY', 'PICKED_UP', 'DELIVERED']) {
        const res = await postStatus(placed.id, adminToken, bad);
        if (res.status !== 409 || res.body?.error?.code !== 'ILLEGAL_TRANSITION') {
          throw new Error(`PLACED->${bad} expected 409 ILLEGAL_TRANSITION, got ${res.status} ${res.rawText}`);
        }
      }

      await setOrderPayment(placed.id, 'SUCCEEDED');
      await postStatus(placed.id, restA.token, 'ACCEPTED');
      await postStatus(placed.id, restA.token, 'READY');

      // Backward READY -> ACCEPTED
      const back = await postStatus(placed.id, adminToken, 'ACCEPTED');
      if (back.status !== 409 || back.body?.error?.code !== 'ILLEGAL_TRANSITION') {
        throw new Error(`READY->ACCEPTED expected 409 ILLEGAL_TRANSITION, got ${back.status} ${back.rawText}`);
      }

      // PICKED_UP -> CANCELLED (illegal even for admin)
      await assignRider(placed.id, riderA.id, 1);
      await postStatus(placed.id, riderA.token, 'PICKED_UP');
      const cancelPicked = await postStatus(placed.id, adminToken, 'CANCELLED');
      if (cancelPicked.status !== 409 || cancelPicked.body?.error?.code !== 'ILLEGAL_TRANSITION') {
        throw new Error(`PICKED_UP->CANCELLED expected 409 ILLEGAL_TRANSITION, got ${cancelPicked.status} ${cancelPicked.rawText}`);
      }

      // DELIVERED -> CANCELLED (illegal even for admin)
      await postStatus(placed.id, riderA.token, 'DELIVERED');
      const cancelDelivered = await postStatus(placed.id, adminToken, 'CANCELLED');
      if (cancelDelivered.status !== 409 || cancelDelivered.body?.error?.code !== 'ILLEGAL_TRANSITION') {
        throw new Error(`DELIVERED->CANCELLED expected 409 ILLEGAL_TRANSITION, got ${cancelDelivered.status} ${cancelDelivered.rawText}`);
      }

      return 'all skipped & backward moves rejected with 409 ILLEGAL_TRANSITION';
    });

    await runCheck('Repeat status returns 409 ILLEGAL_TRANSITION', async () => {
      const order = await createOrderForTest();
      await setOrderPayment(order.id, 'SUCCEEDED');
      await postStatus(order.id, restA.token, 'ACCEPTED');

      const repeatAccepted = await postStatus(order.id, restA.token, 'ACCEPTED');
      if (repeatAccepted.status !== 409 || repeatAccepted.body?.error?.code !== 'ILLEGAL_TRANSITION') {
        throw new Error(`ACCEPTED->ACCEPTED expected 409 ILLEGAL_TRANSITION, got ${repeatAccepted.status} ${repeatAccepted.rawText}`);
      }

      const repeatDelivered = await postStatus(happyOrderId, riderA.token, 'DELIVERED');
      if (repeatDelivered.status !== 409 || repeatDelivered.body?.error?.code !== 'ILLEGAL_TRANSITION') {
        throw new Error(`DELIVERED->DELIVERED expected 409 ILLEGAL_TRANSITION, got ${repeatDelivered.status} ${repeatDelivered.rawText}`);
      }

      await postStatus(order.id, restA.token, 'CANCELLED');
      const repeatCancelled = await postStatus(order.id, adminToken, 'CANCELLED');
      if (repeatCancelled.status !== 409 || repeatCancelled.body?.error?.code !== 'ILLEGAL_TRANSITION') {
        throw new Error(`CANCELLED->CANCELLED expected 409 ILLEGAL_TRANSITION, got ${repeatCancelled.status} ${repeatCancelled.rawText}`);
      }

      return 'ACCEPTED, DELIVERED, CANCELLED repeats all 409';
    });

    await runCheck('Wrong restaurant, wrong rider, wrong customer get 403 (plus 404 unknown, 400 invalid uuid)', async () => {
      const order = await createOrderForTest();
      await setOrderPayment(order.id, 'SUCCEEDED');

      const wrongRest = await postStatus(order.id, restB.token, 'ACCEPTED');
      if (wrongRest.status !== 403) throw new Error(`wrong restaurant expected 403, got ${wrongRest.status}`);
      assertErrorEnvelope(wrongRest.body, 'wrong restaurant');

      const wrongCust = await postStatus(order.id, custB.token, 'CANCELLED');
      if (wrongCust.status !== 403) throw new Error(`wrong customer expected 403, got ${wrongCust.status}`);
      assertErrorEnvelope(wrongCust.body, 'wrong customer');

      await postStatus(order.id, restA.token, 'ACCEPTED');
      await postStatus(order.id, restA.token, 'READY');
      await assignRider(order.id, riderA.id, 1);

      const wrongRider = await postStatus(order.id, riderB.token, 'PICKED_UP');
      if (wrongRider.status !== 403) throw new Error(`wrong rider expected 403, got ${wrongRider.status}`);
      assertErrorEnvelope(wrongRider.body, 'wrong rider');

      // Clean up our rider load via valid delivery.
      await postStatus(order.id, riderA.token, 'PICKED_UP');
      await postStatus(order.id, riderA.token, 'DELIVERED');

      const unknownOrder = await postStatus(randomUUID(), adminToken, 'ACCEPTED');
      if (unknownOrder.status !== 404) throw new Error(`unknown order expected 404, got ${unknownOrder.status}`);
      assertErrorEnvelope(unknownOrder.body, 'unknown order');

      const badUuid = await postStatus('not-a-uuid', adminToken, 'ACCEPTED');
      if (badUuid.status !== 400) throw new Error(`invalid uuid expected 400, got ${badUuid.status}`);
      assertErrorEnvelope(badUuid.body, 'invalid uuid');

      return 'wrong actors=403, unknown=404, invalid_uuid=400';
    });

    await runCheck('Each cancel rule (customer, restaurant, admin across PLACED/ACCEPTED/READY)', async () => {
      // Customer cancels PLACED -> 200
      const cPlaced = await createOrderForTest();
      const r1 = await postStatus(cPlaced.id, custA.token, 'CANCELLED', 'Changed my mind');
      if (r1.status !== 200 || r1.body.status !== 'CANCELLED') {
        throw new Error(`customer cancel PLACED failed: ${r1.status} ${r1.rawText}`);
      }

      // Restaurant cancels PLACED -> 200
      const rPlaced = await createOrderForTest();
      const r2 = await postStatus(rPlaced.id, restA.token, 'CANCELLED', 'Out of stock');
      if (r2.status !== 200 || r2.body.status !== 'CANCELLED') {
        throw new Error(`restaurant cancel PLACED failed: ${r2.status} ${r2.rawText}`);
      }

      // Admin cancels PLACED -> 200
      const aPlaced = await createOrderForTest();
      const r3 = await postStatus(aPlaced.id, adminToken, 'CANCELLED', 'Ops cancel');
      if (r3.status !== 200 || r3.body.status !== 'CANCELLED') {
        throw new Error(`admin cancel PLACED failed: ${r3.status} ${r3.rawText}`);
      }

      // ACCEPTED: customer 403, restaurant 200
      const acc1 = await createOrderForTest();
      await setOrderPayment(acc1.id, 'SUCCEEDED');
      await postStatus(acc1.id, restA.token, 'ACCEPTED');
      const r4 = await postStatus(acc1.id, custA.token, 'CANCELLED');
      if (r4.status !== 403) throw new Error(`customer cancel ACCEPTED expected 403, got ${r4.status}`);
      const r5 = await postStatus(acc1.id, restA.token, 'CANCELLED', 'Kitchen closed');
      if (r5.status !== 200 || r5.body.status !== 'CANCELLED') {
        throw new Error(`restaurant cancel ACCEPTED failed: ${r5.status} ${r5.rawText}`);
      }

      // ACCEPTED: admin 200
      const acc2 = await createOrderForTest();
      await setOrderPayment(acc2.id, 'SUCCEEDED');
      await postStatus(acc2.id, restA.token, 'ACCEPTED');
      const r6 = await postStatus(acc2.id, adminToken, 'CANCELLED', 'Admin override');
      if (r6.status !== 200 || r6.body.status !== 'CANCELLED') {
        throw new Error(`admin cancel ACCEPTED failed: ${r6.status} ${r6.rawText}`);
      }

      // READY: customer 403, restaurant 403, admin 200
      const rdy = await createOrderForTest();
      await setOrderPayment(rdy.id, 'SUCCEEDED');
      await postStatus(rdy.id, restA.token, 'ACCEPTED');
      await postStatus(rdy.id, restA.token, 'READY');
      const r7 = await postStatus(rdy.id, custA.token, 'CANCELLED');
      if (r7.status !== 403) throw new Error(`customer cancel READY expected 403, got ${r7.status}`);
      const r8 = await postStatus(rdy.id, restA.token, 'CANCELLED');
      if (r8.status !== 403) throw new Error(`restaurant cancel READY expected 403, got ${r8.status}`);
      const r9 = await postStatus(rdy.id, adminToken, 'CANCELLED', 'No rider available');
      if (r9.status !== 200 || r9.body.status !== 'CANCELLED') {
        throw new Error(`admin cancel READY failed: ${r9.status} ${r9.rawText}`);
      }

      return 'all 9 cancel rule checks passed';
    });

    await runCheck('Refund on cancel (SUCCEEDED -> REFUNDED; PENDING stays PENDING)', async () => {
      const paid = await createOrderForTest();
      await setOrderPayment(paid.id, 'SUCCEEDED');
      const paidCancel = await postStatus(paid.id, custA.token, 'CANCELLED', 'Refund test');
      if (paidCancel.status !== 200 || paidCancel.body.payment_status !== 'REFUNDED') {
        throw new Error(`expected REFUNDED, got ${paidCancel.status} ${paidCancel.rawText}`);
      }

      const unpaid = await createOrderForTest();
      const unpaidCancel = await postStatus(unpaid.id, custA.token, 'CANCELLED', 'Unpaid cancel');
      if (unpaidCancel.status !== 200 || unpaidCancel.body.payment_status !== 'PENDING') {
        throw new Error(`expected PENDING unchanged, got ${unpaidCancel.status} ${unpaidCancel.rawText}`);
      }

      return 'SUCCEEDED->REFUNDED, PENDING->PENDING';
    });

    await runCheck('Cancel releases rider active_load (clamped at 0) and expires PENDING offers', async () => {
      const order = await createOrderForTest();
      await setOrderPayment(order.id, 'SUCCEEDED');
      await postStatus(order.id, restA.token, 'ACCEPTED');
      await postStatus(order.id, restA.token, 'READY');
      await assignRider(order.id, riderB.id, 1);

      // Insert a PENDING offer strictly for our own test order & rider.
      const offerRes = await pool.query(
        `INSERT INTO offers (order_id, rider_id, status, expires_at)
         VALUES ($1, $2, 'PENDING', NOW() + INTERVAL '30 seconds')
         RETURNING id`,
        [order.id, riderB.id],
      );
      const offerId = offerRes.rows[0].id;

      const cancelRes = await postStatus(order.id, adminToken, 'CANCELLED', 'Cancel with rider');
      if (cancelRes.status !== 200 || cancelRes.body.status !== 'CANCELLED') {
        throw new Error(`cancel failed: ${cancelRes.status} ${cancelRes.rawText}`);
      }

      const loadAfter = await getRiderLoad(riderB.id);
      if (loadAfter !== 0) {
        throw new Error(`expected rider active_load=0, got ${loadAfter}`);
      }

      const { rows: offerRows } = await pool.query(
        'SELECT status, responded_at FROM offers WHERE id = $1',
        [offerId],
      );
      if (offerRows[0].status !== 'EXPIRED' || !offerRows[0].responded_at) {
        throw new Error(`expected offer EXPIRED with responded_at, got ${JSON.stringify(offerRows[0])}`);
      }

      // Verify clamping at 0 when active_load is already 0.
      const zeroOrder = await createOrderForTest();
      await setOrderPayment(zeroOrder.id, 'SUCCEEDED');
      await postStatus(zeroOrder.id, restA.token, 'ACCEPTED');
      await postStatus(zeroOrder.id, restA.token, 'READY');
      await assignRider(zeroOrder.id, riderB.id, 0);
      await postStatus(zeroOrder.id, adminToken, 'CANCELLED', 'Zero load clamp test');
      const loadClamped = await getRiderLoad(riderB.id);
      if (loadClamped !== 0) {
        throw new Error(`expected active_load clamped at 0, got ${loadClamped}`);
      }

      return 'active_load released & clamped at 0, pending offer EXPIRED';
    });

    await runCheck('10 parallel cancel/accept requests leave consistent state & matching order_events', async () => {
      const order = await createOrderForTest();
      await setOrderPayment(order.id, 'SUCCEEDED');

      const tasks = Array.from({ length: 10 }, (_, idx) => {
        const isCancel = idx % 2 === 0;
        const role = isCancel ? 'customer' : 'restaurant';
        const target = isCancel ? 'CANCELLED' : 'ACCEPTED';
        return postStatus(
          order.id,
          isCancel ? custA.token : restA.token,
          target,
          `Race ${target.toLowerCase()} ${idx}`,
        ).then((res) => ({ role, target, res }));
      });

      const outcomes = await Promise.all(tasks);
      const wins = outcomes.filter((o) => o.res.status === 200);
      const losers = outcomes.filter((o) => o.res.status !== 200);

      if (wins.length !== 1 || losers.length !== 9) {
        const summary = outcomes
          .map((o) => `${o.role}->${o.target}:${o.res.status}:${o.res.body?.error?.code ?? o.res.body?.status}`)
          .join(', ');
        throw new Error(`expected 1 win + 9 rejected, got [${summary}]`);
      }

      const winner = wins[0].res.body;
      for (const loser of losers) {
        if (winner.status === 'CANCELLED') {
          if (loser.res.status !== 409 || loser.res.body?.error?.code !== 'ILLEGAL_TRANSITION') {
            throw new Error(`loser ${loser.role}->${loser.target} after CANCELLED expected 409 ILLEGAL_TRANSITION, got ${loser.res.status} ${loser.res.rawText}`);
          }
        } else if (loser.target === 'ACCEPTED') {
          if (loser.res.status !== 409 || loser.res.body?.error?.code !== 'ILLEGAL_TRANSITION') {
            throw new Error(`loser ${loser.role}->ACCEPTED after ACCEPTED expected 409 ILLEGAL_TRANSITION, got ${loser.res.status} ${loser.res.rawText}`);
          }
        } else if (loser.res.status !== 403 || loser.res.body?.error?.code !== 'FORBIDDEN') {
          throw new Error(`loser customer->CANCELLED after ACCEPTED expected 403 FORBIDDEN, got ${loser.res.status} ${loser.res.rawText}`);
        }
      }

      const { rows: dbOrders } = await pool.query(
        'SELECT status, payment_status FROM orders WHERE id = $1',
        [order.id],
      );
      const dbOrder = dbOrders[0];
      if (dbOrder.status !== winner.status || dbOrder.payment_status !== winner.payment_status) {
        throw new Error(`DB mismatch: db=${JSON.stringify(dbOrder)}, winner=${winner.status}/${winner.payment_status}`);
      }
      if (winner.status === 'CANCELLED' && dbOrder.payment_status !== 'REFUNDED') {
        throw new Error(`expected REFUNDED for CANCELLED winner, got ${dbOrder.payment_status}`);
      }
      if (winner.status === 'ACCEPTED' && dbOrder.payment_status !== 'SUCCEEDED') {
        throw new Error(`expected SUCCEEDED for ACCEPTED winner, got ${dbOrder.payment_status}`);
      }

      const { rows: events } = await pool.query(
        'SELECT from_status, to_status FROM order_events WHERE order_id = $1 ORDER BY created_at ASC',
        [order.id],
      );
      if (events.length !== 2 || events[0].to_status !== 'PLACED' || events[1].to_status !== winner.status) {
        throw new Error(`unexpected race events: ${JSON.stringify(events)}`);
      }

      const loserDetail =
        winner.status === 'CANCELLED'
          ? '9x 409 ILLEGAL_TRANSITION'
          : '4x 409 ILLEGAL_TRANSITION + 5x 403 FORBIDDEN';
      return `1x 200 (${winner.status}/${winner.payment_status}) + ${loserDetail}, 2 order_events`;
    });

    const passedCount = results.filter((r) => r.passed).length;
    console.log(`\nSummary: ${passedCount}/${results.length} passed`);
    if (passedCount !== results.length) {
      process.exitCode = 1;
    }
  } finally {
    if (queueEvents) await queueEvents.close().catch(() => {});
    if (queueEventsConn) queueEventsConn.disconnect();
    await pool.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error('Unexpected test runner error:', err.message);
  process.exit(1);
});
