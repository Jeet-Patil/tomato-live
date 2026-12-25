import 'dotenv/config';
import { createHmac, randomUUID } from 'node:crypto';
import pg from 'pg';

const rawBaseUrl = process.argv[2] || process.env.BASE_URL || 'http://127.0.0.1:3000';
const BASE_URL = rawBaseUrl.replace(/\/+$/, '');
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';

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
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is required in environment');
  }

  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const rejectedEventIds = [];

  try {
    console.log(`Running payment webhook tests against ${BASE_URL}`);

    const actorsRes = await request('POST', '/api/eval/actors', {
      body: {
        riders: 0,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
      },
    });
    if (actorsRes.status !== 201) {
      throw new Error(`Failed to create eval actors: HTTP ${actorsRes.status} ${actorsRes.rawText}`);
    }

    const restaurant = actorsRes.body.restaurants[0];
    const customer = actorsRes.body.customers[0];

    async function createOrder(price = 250.5) {
      const res = await request('POST', '/api/orders', {
        token: customer.token,
        headers: { 'Idempotency-Key': `pay-test-${randomUUID()}` },
        body: {
          restaurant_id: restaurant.id,
          items: [{ name: 'Biryani', quantity: 1, price }],
          delivery_location: { lat: 12.975, lng: 77.599 },
        },
      });
      if (res.status !== 201) {
        throw new Error(`Failed to create order: HTTP ${res.status} ${res.rawText}`);
      }
      return res.body;
    }

    async function sendWebhookRaw(rawBody, signatureHeader) {
      const headers = { 'Content-Type': 'application/json' };
      if (signatureHeader !== undefined) {
        headers['X-Signature'] = signatureHeader;
      }
      return request('POST', '/api/payments/webhook', { headers, rawBody });
    }

    let flowEventId = null;

    await runCheck('Create -> accept blocked -> pay -> accept -> ready', async () => {
      const order = await createOrder(250.5);

      const blockedAccept = await request('POST', `/api/orders/${order.id}/status`, {
        token: restaurant.token,
        body: { status: 'ACCEPTED' },
      });
      if (blockedAccept.status !== 409 || blockedAccept.body?.error?.code !== 'PAYMENT_REQUIRED') {
        throw new Error(`expected 409 PAYMENT_REQUIRED before pay, got ${blockedAccept.status} ${blockedAccept.rawText}`);
      }

      flowEventId = `evt_flow_${randomUUID()}`;
      const raw = JSON.stringify({
        id: flowEventId,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: 250.5 },
      });
      const payRes = await sendWebhookRaw(raw, signRawBody(raw));
      if (payRes.status !== 200) {
        throw new Error(`webhook expected 200, got ${payRes.status}: ${payRes.rawText}`);
      }
      if (
        payRes.body?.received !== true ||
        payRes.body?.order_id !== order.id ||
        payRes.body?.payment_status !== 'SUCCEEDED'
      ) {
        throw new Error(`unexpected webhook response: ${payRes.rawText}`);
      }

      const checkOrder = await request('GET', `/api/orders/${order.id}`, { token: customer.token });
      if (checkOrder.body?.status !== 'PLACED' || checkOrder.body?.payment_status !== 'SUCCEEDED') {
        throw new Error(`expected PLACED/SUCCEEDED after webhook, got ${checkOrder.rawText}`);
      }

      const acceptRes = await request('POST', `/api/orders/${order.id}/status`, {
        token: restaurant.token,
        body: { status: 'ACCEPTED' },
      });
      if (acceptRes.status !== 200 || acceptRes.body?.status !== 'ACCEPTED') {
        throw new Error(`accept after pay failed: ${acceptRes.status} ${acceptRes.rawText}`);
      }

      const readyRes = await request('POST', `/api/orders/${order.id}/status`, {
        token: restaurant.token,
        body: { status: 'READY' },
      });
      if (readyRes.status !== 200 || readyRes.body?.status !== 'READY') {
        throw new Error(`ready after accept failed: ${readyRes.status} ${readyRes.rawText}`);
      }

      return `order_id=${order.id}, event_id=${flowEventId}`;
    });

    await runCheck('Valid signature over body with unusual spacing', async () => {
      const order = await createOrder(199.99);
      const eventId = `evt_space_${randomUUID()}`;
      const spacedRaw = `{\n  "id" :   "${eventId}",\t"type": "payment.succeeded",\n\n  "data": {  "order_id" : "${order.id}",   "amount": 199.99  }\n}`;
      const res = await sendWebhookRaw(spacedRaw, signRawBody(spacedRaw));
      if (res.status !== 200 || res.body?.payment_status !== 'SUCCEEDED') {
        throw new Error(`expected 200 SUCCEEDED for spaced raw body, got ${res.status} ${res.rawText}`);
      }
      return `event_id=${eventId}`;
    });

    await runCheck('Missing, malformed, wrong, and tampered-body signatures return 401 INVALID_SIGNATURE', async () => {
      const order = await createOrder(100);
      const cases = [
        { label: 'missing', sig: undefined, raw: JSON.stringify({ id: `evt_miss_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: 100 } }) },
        { label: 'malformed', sig: 'garbage', raw: JSON.stringify({ id: `evt_mal_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: 100 } }) },
        { label: 'wrong_secret', sig: null, raw: JSON.stringify({ id: `evt_wsec_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: 100 } }) },
        { label: 'tampered', sig: null, raw: JSON.stringify({ id: `evt_tamp_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: order.id, amount: 100 } }) },
      ];

      for (const c of cases) {
        const parsed = JSON.parse(c.raw);
        rejectedEventIds.push(parsed.id);
        let sig = c.sig;
        let bodyToSend = c.raw;
        if (c.label === 'wrong_secret') {
          sig = signRawBody(c.raw, 'whsec_wrong_secret_value');
        } else if (c.label === 'tampered') {
          sig = signRawBody(c.raw);
          bodyToSend = c.raw + ' '; // 1 trailing space alters raw bytes!
        }
        const res = await sendWebhookRaw(bodyToSend, sig);
        if (res.status !== 401 || res.body?.error?.code !== 'INVALID_SIGNATURE') {
          throw new Error(`${c.label} expected 401 INVALID_SIGNATURE, got ${res.status} ${res.rawText}`);
        }
        assertErrorEnvelope(res.body, c.label);
      }
      return 'missing, malformed, wrong_secret, tampered all 401';
    });

    await runCheck('Old and future timestamps (>300s) return 401 INVALID_SIGNATURE', async () => {
      const order = await createOrder(120);
      const now = Math.floor(Date.now() / 1000);
      // Use a 360s offset (>300s) so minor client/server clock skew cannot land inside the 300s window.
      for (const [label, ts] of [['old', now - 360], ['future', now + 360]]) {
        const eventId = `evt_${label}_${randomUUID()}`;
        rejectedEventIds.push(eventId);
        const raw = JSON.stringify({
          id: eventId,
          type: 'payment.succeeded',
          data: { order_id: order.id, amount: 120 },
        });
        const res = await sendWebhookRaw(raw, signRawBody(raw, WEBHOOK_SECRET, ts));
        if (res.status !== 401 || res.body?.error?.code !== 'INVALID_SIGNATURE') {
          throw new Error(`${label} expected 401 INVALID_SIGNATURE, got ${res.status} ${res.rawText}`);
        }
        assertErrorEnvelope(res.body, label);
      }
      return 'old (-360s) and future (+360s) both 401';
    });

    await runCheck('Replay of same event id returns 409 DUPLICATE_EVENT', async () => {
      const order = await createOrder(80);
      const eventId = `evt_dup_${randomUUID()}`;
      const raw = JSON.stringify({
        id: eventId,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: 80 },
      });
      const first = await sendWebhookRaw(raw, signRawBody(raw));
      if (first.status !== 200) throw new Error(`first expected 200, got ${first.status} ${first.rawText}`);

      const replay = await sendWebhookRaw(raw, signRawBody(raw));
      if (replay.status !== 409 || replay.body?.error?.code !== 'DUPLICATE_EVENT') {
        throw new Error(`replay expected 409 DUPLICATE_EVENT, got ${replay.status} ${replay.rawText}`);
      }
      assertErrorEnvelope(replay.body, 'replay');
      return `code=${replay.body.error.code}`;
    });

    await runCheck('10 parallel copies of one event give exactly one 200 and nine 409 DUPLICATE_EVENT', async () => {
      const order = await createOrder(150);
      const eventId = `evt_par_${randomUUID()}`;
      const raw = JSON.stringify({
        id: eventId,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: 150 },
      });
      const sig = signRawBody(raw);

      const responses = await Promise.all(
        Array.from({ length: 10 }, () => sendWebhookRaw(raw, sig)),
      );
      const ok = responses.filter((r) => r.status === 200);
      const dup = responses.filter((r) => r.status === 409 && r.body?.error?.code === 'DUPLICATE_EVENT');
      if (ok.length !== 1 || dup.length !== 9) {
        const summary = responses.map((r) => `${r.status}:${r.body?.error?.code ?? 'OK'}`).join(',');
        throw new Error(`expected 1x 200 + 9x 409 DUPLICATE_EVENT, got [${summary}]`);
      }

      const { rows } = await pool.query('SELECT count(*)::int AS cnt FROM payment_events WHERE event_id = $1', [eventId]);
      if (rows[0].cnt !== 1) throw new Error(`expected 1 payment_events row, got ${rows[0].cnt}`);
      return '1x 200 + 9x 409 DUPLICATE_EVENT, 1 DB row';
    });

    await runCheck('Two different events for one order both return 200 and record both events', async () => {
      const order = await createOrder(220.75);
      const evt1 = `evt_two1_${randomUUID()}`;
      const evt2 = `evt_two2_${randomUUID()}`;

      const raw1 = JSON.stringify({ id: evt1, type: 'payment.succeeded', data: { order_id: order.id, amount: 220.75 } });
      const res1 = await sendWebhookRaw(raw1, signRawBody(raw1));
      if (res1.status !== 200 || res1.body?.payment_status !== 'SUCCEEDED') {
        throw new Error(`evt1 failed: ${res1.status} ${res1.rawText}`);
      }

      const raw2 = JSON.stringify({ id: evt2, type: 'payment.succeeded', data: { order_id: order.id, amount: 220.75 } });
      const res2 = await sendWebhookRaw(raw2, signRawBody(raw2));
      if (res2.status !== 200 || res2.body?.payment_status !== 'SUCCEEDED') {
        throw new Error(`evt2 failed: ${res2.status} ${res2.rawText}`);
      }

      const { rows } = await pool.query(
        'SELECT count(*)::int AS cnt FROM payment_events WHERE order_id = $1',
        [order.id],
      );
      if (rows[0].cnt !== 2) throw new Error(`expected 2 payment_events rows, got ${rows[0].cnt}`);
      return '2 distinct events recorded, status unchanged';
    });

    await runCheck('Wrong amount returns 400 AMOUNT_MISMATCH, then correct amount still works', async () => {
      const order = await createOrder(310.5);
      const eventId = `evt_amt_${randomUUID()}`;

      const badRaw = JSON.stringify({
        id: eventId,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: 310.49 },
      });
      const badRes = await sendWebhookRaw(badRaw, signRawBody(badRaw));
      if (badRes.status !== 400 || badRes.body?.error?.code !== 'AMOUNT_MISMATCH') {
        throw new Error(`expected 400 AMOUNT_MISMATCH, got ${badRes.status} ${badRes.rawText}`);
      }
      assertErrorEnvelope(badRes.body, 'AMOUNT_MISMATCH');

      const goodRaw = JSON.stringify({
        id: eventId,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: 310.5 },
      });
      const goodRes = await sendWebhookRaw(goodRaw, signRawBody(goodRaw));
      if (goodRes.status !== 200 || goodRes.body?.payment_status !== 'SUCCEEDED') {
        throw new Error(`retry with correct amount failed: ${goodRes.status} ${goodRes.rawText}`);
      }
      return '400 AMOUNT_MISMATCH rolled back -> retry 200 SUCCEEDED';
    });

    await runCheck('Unsupported event type returns 400 and leaves no row', async () => {
      const order = await createOrder(50);
      const eventId = `evt_type_${randomUUID()}`;
      rejectedEventIds.push(eventId);
      const raw = JSON.stringify({
        id: eventId,
        type: 'payment.failed',
        data: { order_id: order.id, amount: 50 },
      });
      const res = await sendWebhookRaw(raw, signRawBody(raw));
      if (res.status !== 400) {
        throw new Error(`expected 400 for unsupported event type, got ${res.status} ${res.rawText}`);
      }
      assertErrorEnvelope(res.body, 'unsupported type');
      return `code=${res.body.error.code}`;
    });

    await runCheck('Unknown order returns 404 ORDER_NOT_FOUND', async () => {
      const eventId = `evt_unk_${randomUUID()}`;
      rejectedEventIds.push(eventId);
      const raw = JSON.stringify({
        id: eventId,
        type: 'payment.succeeded',
        data: { order_id: randomUUID(), amount: 100 },
      });
      const res = await sendWebhookRaw(raw, signRawBody(raw));
      if (res.status !== 404 || res.body?.error?.code !== 'ORDER_NOT_FOUND') {
        throw new Error(`expected 404 ORDER_NOT_FOUND, got ${res.status} ${res.rawText}`);
      }
      assertErrorEnvelope(res.body, 'unknown order');
      return `code=${res.body.error.code}`;
    });

    await runCheck('Payment on cancelled order sets REFUNDED and stays CANCELLED', async () => {
      const order = await createOrder(175);
      const cancelRes = await request('POST', `/api/orders/${order.id}/status`, {
        token: customer.token,
        body: { status: 'CANCELLED', reason: 'Cancel before webhook' },
      });
      if (cancelRes.status !== 200 || cancelRes.body?.status !== 'CANCELLED') {
        throw new Error(`cancel failed: ${cancelRes.status} ${cancelRes.rawText}`);
      }

      const eventId = `evt_canc_${randomUUID()}`;
      const raw = JSON.stringify({
        id: eventId,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: 175 },
      });
      const payRes = await sendWebhookRaw(raw, signRawBody(raw));
      if (payRes.status !== 200 || payRes.body?.payment_status !== 'REFUNDED') {
        throw new Error(`expected 200 REFUNDED, got ${payRes.status} ${payRes.rawText}`);
      }

      const checkOrder = await request('GET', `/api/orders/${order.id}`, { token: customer.token });
      if (checkOrder.body?.status !== 'CANCELLED' || checkOrder.body?.payment_status !== 'REFUNDED') {
        throw new Error(`expected CANCELLED/REFUNDED, got ${checkOrder.rawText}`);
      }
      return 'order stayed CANCELLED, payment_status=REFUNDED';
    });

    await runCheck('Rejected requests leave no payment_events row', async () => {
      if (rejectedEventIds.length === 0) throw new Error('no rejected event ids tracked');
      const { rows } = await pool.query(
        'SELECT event_id FROM payment_events WHERE event_id = ANY($1::text[])',
        [rejectedEventIds],
      );
      if (rows.length !== 0) {
        throw new Error(`found unexpected payment_events rows for rejected requests: ${rows.map((r) => r.event_id).join(', ')}`);
      }
      return `0 rows found across ${rejectedEventIds.length} rejected event ids`;
    });

    const passedCount = results.filter((r) => r.passed).length;
    console.log(`\nSummary: ${passedCount}/${results.length} passed`);
    if (passedCount !== results.length) {
      process.exitCode = 1;
    }
  } finally {
    await pool.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error('Unexpected test runner error:', err.message);
  process.exit(1);
});
