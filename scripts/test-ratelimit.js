import 'dotenv/config';
import { randomBytes, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';

const rawBaseUrl = process.argv[2] || process.env.BASE_URL || 'http://127.0.0.1:3000';
const BASE_URL = rawBaseUrl.replace(/\/+$/, '');
const EXPECTED_LIMIT = Number(process.env.TEST_RATE_LIMIT || 5);

const results = [];

function assertTrue(condition, message) {
  if (!condition) throw new Error(message);
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function randomIpv6() {
  const bytes = randomBytes(6);
  const g1 = bytes.readUInt16BE(0).toString(16);
  const g2 = bytes.readUInt16BE(2).toString(16);
  const g3 = bytes.readUInt16BE(4).toString(16);
  return `2001:db8:${g1}:${g2}:${g3}::1`;
}

function signTestToken(role = 'customer', id = randomUUID()) {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error('JWT_SECRET is required in env to sign test tokens without creating DB users');
  }
  return jwt.sign(
    {
      sub: id,
      role,
      email: `ratelimit-${id.slice(0, 8)}@test.local`,
    },
    secret,
    { algorithm: 'HS256', expiresIn: '10m' },
  );
}

async function request(method, path, { token, headers = {}, body } = {}) {
  const reqHeaders = { ...headers };
  if (token) {
    reqHeaders.Authorization = `Bearer ${token}`;
  }
  if (body !== undefined) {
    reqHeaders['Content-Type'] = 'application/json';
  }

  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: reqHeaders,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }

  return { status: res.status, headers: res.headers, body: json, text };
}

function getRateLimitHeaders(headers) {
  return {
    limit: headers.get('x-ratelimit-limit'),
    remaining: headers.get('x-ratelimit-remaining'),
    reset: headers.get('x-ratelimit-reset'),
    retryAfter: headers.get('retry-after'),
  };
}

function assertNoRateLimitHeaders(headers, label) {
  const rl = getRateLimitHeaders(headers);
  assertEqual(rl.limit, null, `${label} X-RateLimit-Limit`);
  assertEqual(rl.remaining, null, `${label} X-RateLimit-Remaining`);
  assertEqual(rl.reset, null, `${label} X-RateLimit-Reset`);
  assertEqual(rl.retryAfter, null, `${label} Retry-After`);
}

function assertValidReset(resetStr, label) {
  assertTrue(resetStr !== null && /^\d+$/.test(resetStr), `${label} X-RateLimit-Reset must be integer string, got ${resetStr}`);
  const reset = Number(resetStr);
  assertTrue(reset >= 1 && reset <= 60, `${label} X-RateLimit-Reset out of range (1..60): ${reset}`);
  return reset;
}

function assertRateLimitedResponse(res, limit, label) {
  assertEqual(res.status, 429, `${label} status`);
  const rl = getRateLimitHeaders(res.headers);
  assertEqual(rl.limit, String(limit), `${label} X-RateLimit-Limit`);
  assertEqual(rl.remaining, '0', `${label} X-RateLimit-Remaining`);
  const reset = assertValidReset(rl.reset, label);
  assertTrue(rl.retryAfter !== null && /^\d+$/.test(rl.retryAfter), `${label} Retry-After missing or invalid: ${rl.retryAfter}`);
  const retryAfter = Number(rl.retryAfter);
  assertTrue(retryAfter >= 1 && retryAfter <= 60, `${label} Retry-After out of range (1..60): ${retryAfter}`);
  assertEqual(retryAfter, reset, `${label} Retry-After matches X-RateLimit-Reset`);

  assertTrue(res.body && typeof res.body === 'object' && res.body.error, `${label} error envelope missing`);
  assertEqual(res.body.error.code, 'RATE_LIMITED', `${label} error.code`);
  assertTrue(typeof res.body.error.message === 'string' && res.body.error.message.length > 0, `${label} error.message`);
  assertEqual(res.body.error.details?.retryAfterSeconds, retryAfter, `${label} error.details.retryAfterSeconds`);
}

async function runCheck(name, fn) {
  try {
    const detail = await fn();
    results.push({ name, passed: true });
    console.log(`PASS: ${name}${detail ? ` (${detail})` : ''}`);
  } catch (err) {
    results.push({ name, passed: false, error: err.message });
    console.error(`FAIL: ${name} -> ${err.message}`);
  }
}

async function main() {
  console.log(`Running rate limit tests against ${BASE_URL} (expected limit=${EXPECTED_LIMIT}/60s)`);

  const ipLogin = randomIpv6();
  const ipSeparate = randomIpv6();
  const ipXff = randomIpv6();
  const ipInvalidCf = randomIpv6();
  const userA = randomUUID();
  const userB = randomUUID();
  const tokenUserA = signTestToken('customer', userA);
  const tokenUserB = signTestToken('customer', userB);
  const tokenAdmin = signTestToken('admin', randomUUID());
  const tokenRider = signTestToken('rider', randomUUID());

  await runCheck('POST /api/auth/login counts down headers and returns 429 on request limit+1', async () => {
    for (let i = 1; i <= EXPECTED_LIMIT; i += 1) {
      const res = await request('POST', '/api/auth/login', {
        headers: { 'CF-Connecting-IP': ipLogin },
        body: {},
      });
      assertEqual(res.status, 400, `login req ${i} (invalid body should hit limiter before validation)`);
      assertEqual(res.body?.error?.code, 'VALIDATION_ERROR', `login req ${i} error code`);
      const rl = getRateLimitHeaders(res.headers);
      assertEqual(rl.limit, String(EXPECTED_LIMIT), `login req ${i} limit`);
      assertEqual(rl.remaining, String(EXPECTED_LIMIT - i), `login req ${i} remaining`);
      assertValidReset(rl.reset, `login req ${i}`);
      assertEqual(rl.retryAfter, null, `login req ${i} retry-after`);
    }

    const blocked = await request('POST', '/api/auth/login', {
      headers: { 'CF-Connecting-IP': ipLogin },
      body: {},
    });
    assertRateLimitedResponse(blocked, EXPECTED_LIMIT, 'login blocked');
    return `1..${EXPECTED_LIMIT} -> 400 countdown, ${EXPECTED_LIMIT + 1} -> 429 RATE_LIMITED`;
  });

  await runCheck('POST /api/auth/register has separate counter from login', async () => {
    // Exhaust login for ipSeparate first
    for (let i = 1; i <= EXPECTED_LIMIT; i += 1) {
      const res = await request('POST', '/api/auth/login', {
        headers: { 'CF-Connecting-IP': ipSeparate },
        body: {},
      });
      assertEqual(res.status, 400, `setup login req ${i}`);
    }
    const loginBlocked = await request('POST', '/api/auth/login', {
      headers: { 'CF-Connecting-IP': ipSeparate },
      body: {},
    });
    assertRateLimitedResponse(loginBlocked, EXPECTED_LIMIT, 'login exhausted');

    // Register on the SAME IP must start fresh at EXPECTED_LIMIT - 1
    for (let i = 1; i <= EXPECTED_LIMIT; i += 1) {
      const res = await request('POST', '/api/auth/register', {
        headers: { 'CF-Connecting-IP': ipSeparate },
        body: {},
      });
      assertEqual(res.status, 400, `register req ${i}`);
      assertEqual(res.body?.error?.code, 'VALIDATION_ERROR', `register req ${i} error code`);
      const rl = getRateLimitHeaders(res.headers);
      assertEqual(rl.limit, String(EXPECTED_LIMIT), `register req ${i} limit`);
      assertEqual(rl.remaining, String(EXPECTED_LIMIT - i), `register req ${i} remaining`);
      assertValidReset(rl.reset, `register req ${i}`);
    }

    const regBlocked = await request('POST', '/api/auth/register', {
      headers: { 'CF-Connecting-IP': ipSeparate },
      body: {},
    });
    assertRateLimitedResponse(regBlocked, EXPECTED_LIMIT, 'register blocked');
    return 'exhausted login did not affect register counter';
  });

  await runCheck('POST /api/support/ask runs after auth/role and has separate counters per user', async () => {
    // 401 and 403 must happen before rate limiter (no headers)
    const noAuth = await request('POST', '/api/support/ask', { body: {} });
    assertEqual(noAuth.status, 401, 'unauthenticated support/ask');
    assertNoRateLimitHeaders(noAuth.headers, '401 support/ask');

    const wrongRole = await request('POST', '/api/support/ask', { token: tokenRider, body: {} });
    assertEqual(wrongRole.status, 403, 'rider support/ask');
    assertNoRateLimitHeaders(wrongRole.headers, '403 support/ask');

    // Same IP as exhausted login/register (ipSeparate) must not block support/ask
    for (let i = 1; i <= EXPECTED_LIMIT; i += 1) {
      const res = await request('POST', '/api/support/ask', {
        token: tokenUserA,
        headers: { 'CF-Connecting-IP': ipSeparate },
        body: {},
      });
      assertEqual(res.status, 400, `support userA req ${i}`);
      assertEqual(res.body?.error?.code, 'VALIDATION_ERROR', `support userA req ${i} error code`);
      const rl = getRateLimitHeaders(res.headers);
      assertEqual(rl.limit, String(EXPECTED_LIMIT), `support userA req ${i} limit`);
      assertEqual(rl.remaining, String(EXPECTED_LIMIT - i), `support userA req ${i} remaining`);
      assertValidReset(rl.reset, `support userA req ${i}`);
    }

    const userABlocked = await request('POST', '/api/support/ask', {
      token: tokenUserA,
      headers: { 'CF-Connecting-IP': ipSeparate },
      body: {},
    });
    assertRateLimitedResponse(userABlocked, EXPECTED_LIMIT, 'support userA blocked');

    // User B on the SAME IP must still have a full counter
    const userBRes = await request('POST', '/api/support/ask', {
      token: tokenUserB,
      headers: { 'CF-Connecting-IP': ipSeparate },
      body: {},
    });
    assertEqual(userBRes.status, 400, 'support userB req 1');
    const rlB = getRateLimitHeaders(userBRes.headers);
    assertEqual(rlB.limit, String(EXPECTED_LIMIT), 'support userB limit');
    assertEqual(rlB.remaining, String(EXPECTED_LIMIT - 1), 'support userB remaining');
    assertValidReset(rlB.reset, 'support userB req 1');

    return '401/403 bypassed limiter; userA blocked while userB remained fresh';
  });

  await runCheck('X-Forwarded-For is ignored and invalid CF-Connecting-IP falls back to req.ip', async () => {
    const r1 = await request('POST', '/api/auth/login', {
      headers: { 'CF-Connecting-IP': ipXff, 'X-Forwarded-For': '198.51.100.1' },
      body: {},
    });
    const r2 = await request('POST', '/api/auth/login', {
      headers: { 'CF-Connecting-IP': ipXff, 'X-Forwarded-For': '198.51.100.2' },
      body: {},
    });
    assertEqual(r1.headers.get('x-ratelimit-remaining'), String(EXPECTED_LIMIT - 1), 'first with XFF');
    assertEqual(r2.headers.get('x-ratelimit-remaining'), String(EXPECTED_LIMIT - 2), 'second with different XFF shares counter');

    // Invalid CF-Connecting-IP should not throw and should fall back to req.ip
    const bad1 = await request('POST', '/api/auth/login', {
      headers: { 'CF-Connecting-IP': 'not-an-ip', 'X-Forwarded-For': '198.51.100.3' },
      body: {},
    });
    const bad2 = await request('POST', '/api/auth/login', {
      headers: { 'CF-Connecting-IP': '1.2.3.4, 5.6.7.8', 'X-Forwarded-For': '198.51.100.4' },
      body: {},
    });
    assertEqual(bad1.status, 400, 'invalid CF-Connecting-IP status');
    assertEqual(bad2.status, 400, 'multi CF-Connecting-IP status');
    const rem1 = Number(bad1.headers.get('x-ratelimit-remaining'));
    const rem2 = Number(bad2.headers.get('x-ratelimit-remaining'));
    assertEqual(rem2, rem1 - 1, 'invalid CF-Connecting-IP values fall back to same req.ip counter');

    // Valid IPv4 CF-Connecting-IP is distinct from req.ip fallback
    const testIpv4 = `198.51.100.${1 + (randomBytes(1)[0] % 250)}`;
    const ipv4Res = await request('POST', '/api/auth/login', {
      headers: { 'CF-Connecting-IP': testIpv4, 'X-Forwarded-For': ipInvalidCf },
      body: {},
    });
    assertEqual(ipv4Res.headers.get('x-ratelimit-remaining'), String(EXPECTED_LIMIT - 1), 'valid IPv4 CF-Connecting-IP fresh counter');

    return 'XFF ignored, invalid/multi CF-Connecting-IP falls back to req.ip';
  });

  await runCheck('Unlimited routes have no rate limit headers', async () => {
    const checks = [
      ['GET /ping', await request('GET', '/ping')],
      ['GET /health', await request('GET', '/health')],
      ['GET /openapi.json', await request('GET', '/openapi.json')],
      ['GET /docs/', await request('GET', '/docs/')],
      ['GET /api/support/delays', await request('GET', '/api/support/delays', { token: tokenAdmin })],
      ['GET /api/orders/not-a-uuid', await request('GET', '/api/orders/not-a-uuid', { token: tokenUserA })],
      ['POST /api/orders (invalid)', await request('POST', '/api/orders', { token: tokenUserA, body: {} })],
      ['GET /api/riders/not-a-uuid/offers', await request('GET', '/api/riders/not-a-uuid/offers', { token: tokenAdmin })],
      ['POST /api/riders/not-a-uuid/location', await request('POST', '/api/riders/not-a-uuid/location', { token: tokenRider, body: {} })],
      ['POST /api/payments/webhook', await request('POST', '/api/payments/webhook', { body: {} })],
    ];

    for (const [label, res] of checks) {
      assertNoRateLimitHeaders(res.headers, label);
    }
    return `${checks.length} unlimited routes checked`;
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  console.log(`\nSummary: ${passed}/${results.length} passed, ${failed} failed`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Fatal rate limit test error:', err.message);
  process.exitCode = 1;
});
