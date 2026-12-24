import { randomUUID } from 'node:crypto';

const rawBaseUrl = process.argv[2] || process.env.BASE_URL || 'http://127.0.0.1:3000';
const BASE_URL = rawBaseUrl.replace(/\/+$/, '');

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
    throw new Error(`${label}: expected total to be a finite number, got ${typeof order.total} (${order.total})`);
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
  console.log(`Running orders API tests against ${BASE_URL}`);

  const actorsRes = await request('POST', '/api/eval/actors', {
    body: {
      riders: 1,
      restaurants: 1,
      customers: 2,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    },
  });

  if (actorsRes.status !== 201) {
    console.error(`Failed to create eval actors: HTTP ${actorsRes.status} ${actorsRes.rawText}`);
    process.exit(1);
  }

  const restaurant = actorsRes.body.restaurants[0];
  const customerA = actorsRes.body.customers[0];
  const customerB = actorsRes.body.customers[1];
  const rider = actorsRes.body.riders[0];

  const baseOrderBody = {
    restaurant_id: restaurant.id,
    items: [
      { name: 'Masala Dosa', quantity: 2, price: 125.5 },
      { name: 'Filter Coffee', quantity: 1, price: 49.99 },
    ],
    delivery_location: { lat: 12.975, lng: 77.599 },
    total: 1, // Client-sent total must be ignored; server total = 2*125.50 + 49.99 = 300.99.
  };
  const expectedTotal = 300.99;

  const firstKey = `test-create-${randomUUID()}`;
  let createdOrder = null;

  await runCheck('Successful create (ignores client total, numeric total, GET by owner & restaurant)', async () => {
    const res = await request('POST', '/api/orders', {
      token: customerA.token,
      headers: { 'Idempotency-Key': firstKey },
      body: baseOrderBody,
    });
    if (res.status !== 201) {
      throw new Error(`expected 201, got ${res.status}: ${res.rawText}`);
    }
    assertOrderShape(res.body, 'POST /api/orders');
    if (res.body.status !== 'PLACED') throw new Error(`expected status PLACED, got ${res.body.status}`);
    if (res.body.payment_status !== 'PENDING') throw new Error(`expected payment_status PENDING, got ${res.body.payment_status}`);
    if (res.body.rider_id !== null) throw new Error(`expected rider_id null, got ${res.body.rider_id}`);
    if (res.body.total !== expectedTotal) throw new Error(`expected total ${expectedTotal}, got ${res.body.total}`);
    if (res.body.customer_id !== customerA.id) throw new Error(`customer_id mismatch`);
    if (res.body.restaurant_id !== restaurant.id) throw new Error(`restaurant_id mismatch`);

    createdOrder = res.body;

    const getByCustomer = await request('GET', `/api/orders/${createdOrder.id}`, { token: customerA.token });
    if (getByCustomer.status !== 200) throw new Error(`owner GET expected 200, got ${getByCustomer.status}`);
    assertOrderShape(getByCustomer.body, 'GET /api/orders/:id (customer)');
    if (getByCustomer.body.id !== createdOrder.id) throw new Error(`owner GET returned different id`);

    const getByRestaurant = await request('GET', `/api/orders/${createdOrder.id}`, { token: restaurant.token });
    if (getByRestaurant.status !== 200) throw new Error(`restaurant GET expected 200, got ${getByRestaurant.status}`);
    assertOrderShape(getByRestaurant.body, 'GET /api/orders/:id (restaurant)');

    return `order_id=${createdOrder.id}, total=${createdOrder.total}`;
  });

  await runCheck('Same key and body returns same order id (different key ordering)', async () => {
    const reorderedBody = {
      delivery_location: { lng: 77.599, lat: 12.975 },
      items: [
        { price: 125.5, name: 'Masala Dosa', quantity: 2 },
        { quantity: 1, price: 49.99, name: 'Filter Coffee' },
      ],
      restaurant_id: restaurant.id,
      total: 999999, // Ignored
    };
    const res = await request('POST', '/api/orders', {
      token: customerA.token,
      headers: { 'Idempotency-Key': firstKey },
      body: reorderedBody,
    });
    if (res.status !== 201) {
      throw new Error(`expected 201, got ${res.status}: ${res.rawText}`);
    }
    assertOrderShape(res.body, 'replay POST /api/orders');
    if (res.body.id !== createdOrder.id) {
      throw new Error(`expected same order id ${createdOrder.id}, got ${res.body.id}`);
    }
    return `replayed order_id=${res.body.id}`;
  });

  await runCheck('Same key with different body returns 409 IDEMPOTENCY_KEY_REUSED', async () => {
    const differentBody = {
      ...baseOrderBody,
      items: [{ name: 'Idli Vada', quantity: 1, price: 80 }],
    };
    const res = await request('POST', '/api/orders', {
      token: customerA.token,
      headers: { 'Idempotency-Key': firstKey },
      body: differentBody,
    });
    if (res.status !== 409) {
      throw new Error(`expected 409, got ${res.status}: ${res.rawText}`);
    }
    assertErrorEnvelope(res.body, '409 replay');
    if (res.body.error.code !== 'IDEMPOTENCY_KEY_REUSED') {
      throw new Error(`expected error code IDEMPOTENCY_KEY_REUSED, got ${res.body.error.code}`);
    }
    return `code=${res.body.error.code}`;
  });

  await runCheck('10 parallel requests with one new key create exactly 1 order', async () => {
    const parallelKey = `test-parallel-${randomUUID()}`;
    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        request('POST', '/api/orders', {
          token: customerA.token,
          headers: { 'Idempotency-Key': parallelKey },
          body: baseOrderBody,
        }),
      ),
    );
    const bad = responses.filter((r) => r.status !== 201);
    if (bad.length > 0) {
      throw new Error(`${bad.length}/10 requests did not return 201 (sample: ${bad[0].status} ${bad[0].rawText})`);
    }
    const ids = new Set(responses.map((r) => r.body?.id));
    if (ids.size !== 1) {
      throw new Error(`expected 1 unique order id, got ${ids.size}: ${[...ids].join(', ')}`);
    }
    const [onlyId] = ids;
    if (!onlyId) throw new Error('missing order id in parallel responses');
    return `10/10 returned order_id=${onlyId}`;
  });

  await runCheck('Missing Idempotency-Key header returns 400', async () => {
    const res = await request('POST', '/api/orders', {
      token: customerA.token,
      body: baseOrderBody,
    });
    if (res.status !== 400) {
      throw new Error(`expected 400, got ${res.status}: ${res.rawText}`);
    }
    assertErrorEnvelope(res.body, 'missing header');
    return `code=${res.body.error.code}`;
  });

  await runCheck('Bad body returns 400 (and failed 404 request does not consume key)', async () => {
    const badRes = await request('POST', '/api/orders', {
      token: customerA.token,
      headers: { 'Idempotency-Key': `test-bad-${randomUUID()}` },
      body: {
        restaurant_id: restaurant.id,
        items: [{ name: 'Bad Price Item', quantity: 1, price: 10.123 }],
        delivery_location: { lat: 12.975, lng: 77.599 },
      },
    });
    if (badRes.status !== 400) {
      throw new Error(`expected 400 for 3-decimal price, got ${badRes.status}: ${badRes.rawText}`);
    }
    assertErrorEnvelope(badRes.body, 'bad body');

    const retryKey = `test-retry-after-404-${randomUUID()}`;
    const missingRestRes = await request('POST', '/api/orders', {
      token: customerA.token,
      headers: { 'Idempotency-Key': retryKey },
      body: {
        ...baseOrderBody,
        restaurant_id: randomUUID(),
      },
    });
    if (missingRestRes.status !== 404) {
      throw new Error(`expected 404 for unknown restaurant, got ${missingRestRes.status}: ${missingRestRes.rawText}`);
    }
    assertErrorEnvelope(missingRestRes.body, 'unknown restaurant');

    const retryRes = await request('POST', '/api/orders', {
      token: customerA.token,
      headers: { 'Idempotency-Key': retryKey },
      body: baseOrderBody,
    });
    if (retryRes.status !== 201) {
      throw new Error(`expected 201 retrying key after 404, got ${retryRes.status}: ${retryRes.rawText}`);
    }
    return `400 bad body + 404 freed key -> 201`;
  });

  await runCheck('No token returns 401', async () => {
    const res = await request('POST', '/api/orders', {
      headers: { 'Idempotency-Key': `test-noauth-${randomUUID()}` },
      body: baseOrderBody,
    });
    if (res.status !== 401) {
      throw new Error(`expected 401, got ${res.status}: ${res.rawText}`);
    }
    assertErrorEnvelope(res.body, 'no token');
    return `code=${res.body.error.code}`;
  });

  await runCheck('Wrong role returns 403', async () => {
    const restRes = await request('POST', '/api/orders', {
      token: restaurant.token,
      headers: { 'Idempotency-Key': `test-role-rest-${randomUUID()}` },
      body: baseOrderBody,
    });
    if (restRes.status !== 403) {
      throw new Error(`restaurant POST expected 403, got ${restRes.status}: ${restRes.rawText}`);
    }
    assertErrorEnvelope(restRes.body, 'restaurant role');

    const riderRes = await request('POST', '/api/orders', {
      token: rider.token,
      headers: { 'Idempotency-Key': `test-role-rider-${randomUUID()}` },
      body: baseOrderBody,
    });
    if (riderRes.status !== 403) {
      throw new Error(`rider POST expected 403, got ${riderRes.status}: ${riderRes.rawText}`);
    }
    assertErrorEnvelope(riderRes.body, 'rider role');
    return `restaurant=403, rider=403`;
  });

  await runCheck('Another customer cannot view order (plus unassigned rider 403, invalid uuid 400, unknown id 404)', async () => {
    if (!createdOrder) throw new Error('skipped because initial create failed');

    const otherCustRes = await request('GET', `/api/orders/${createdOrder.id}`, { token: customerB.token });
    if (otherCustRes.status !== 403) {
      throw new Error(`other customer GET expected 403, got ${otherCustRes.status}: ${otherCustRes.rawText}`);
    }
    assertErrorEnvelope(otherCustRes.body, 'other customer GET');

    const riderGetRes = await request('GET', `/api/orders/${createdOrder.id}`, { token: rider.token });
    if (riderGetRes.status !== 403) {
      throw new Error(`unassigned rider GET expected 403, got ${riderGetRes.status}: ${riderGetRes.rawText}`);
    }
    assertErrorEnvelope(riderGetRes.body, 'unassigned rider GET');

    const invalidUuidRes = await request('GET', '/api/orders/not-a-uuid', { token: customerA.token });
    if (invalidUuidRes.status !== 400) {
      throw new Error(`invalid uuid GET expected 400, got ${invalidUuidRes.status}: ${invalidUuidRes.rawText}`);
    }
    assertErrorEnvelope(invalidUuidRes.body, 'invalid uuid GET');

    const unknownIdRes = await request('GET', `/api/orders/${randomUUID()}`, { token: customerA.token });
    if (unknownIdRes.status !== 404) {
      throw new Error(`unknown id GET expected 404, got ${unknownIdRes.status}: ${unknownIdRes.rawText}`);
    }
    assertErrorEnvelope(unknownIdRes.body, 'unknown id GET');

    return 'other_customer=403, unassigned_rider=403, invalid_uuid=400, unknown_id=404';
  });

  const passedCount = results.filter((r) => r.passed).length;
  console.log(`\nSummary: ${passedCount}/${results.length} passed`);
  if (passedCount !== results.length) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Unexpected test runner error:', err);
  process.exit(1);
});
