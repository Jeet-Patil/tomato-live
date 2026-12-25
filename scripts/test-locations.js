import 'dotenv/config';
import { randomUUID } from 'node:crypto';

const rawBaseUrl = process.argv[2] || process.env.BASE_URL || 'http://127.0.0.1:3000';
const BASE_URL = rawBaseUrl.replace(/\/+$/, '');
const isLocalTarget = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(BASE_URL);

const REDIS_GEO_MAX_LAT = 85.05112878;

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
  console.log(`Running rider location tests against ${BASE_URL}`);

  const actorsRes = await request('POST', '/api/eval/actors', {
    body: {
      riders: 2,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    },
  });

  if (actorsRes.status !== 201) {
    console.error(`Failed to create eval actors: HTTP ${actorsRes.status} ${actorsRes.rawText}`);
    process.exit(1);
  }

  const riderA = actorsRes.body.riders[0];
  const riderB = actorsRes.body.riders[1];
  const restaurant = actorsRes.body.restaurants[0];
  const customer = actorsRes.body.customers[0];

  let adminToken = null;
  if (process.env.SEED_ADMIN_PASSWORD) {
    const adminEmail = process.env.SEED_ADMIN_EMAIL || 'admin@tomato.local';
    const adminLoginRes = await request('POST', '/api/auth/login', {
      body: { email: adminEmail, password: process.env.SEED_ADMIN_PASSWORD },
    });
    if (adminLoginRes.status === 200 && adminLoginRes.body?.token) {
      adminToken = adminLoginRes.body.token;
    }
  }

  let redisModule = null;
  let storeModule = null;
  const cleanupRiderIds = new Set([riderA.id, riderB.id]);

  try {
    if (isLocalTarget && process.env.REDIS_URL) {
      redisModule = await import('../src/db/redis.js');
      storeModule = await import('../src/modules/riders/riderLocation.store.js');
    }

    await runCheck('Valid ping returns 200 and updates Redis GEO + 60s TTL', async () => {
      const coords = { lat: 12.9781, lng: 77.6012 };
      const res = await request('POST', `/api/riders/${riderA.id}/location`, {
        token: riderA.token,
        body: coords,
      });
      if (res.status !== 200) {
        throw new Error(`expected 200, got ${res.status}: ${res.rawText}`);
      }
      if (
        res.body?.rider_id !== riderA.id ||
        res.body?.lat !== coords.lat ||
        res.body?.lng !== coords.lng ||
        res.body?.ttl_seconds !== 60
      ) {
        throw new Error(`unexpected response body: ${res.rawText}`);
      }

      if (redisModule && storeModule) {
        await redisModule.ensureRedisConnected();
        const [pos, ttl] = await Promise.all([
          redisModule.redis.geopos(storeModule.RIDERS_GEO_KEY, riderA.id),
          redisModule.redis.ttl(storeModule.riderLastSeenKey(riderA.id)),
        ]);
        if (!pos || !pos[0]) {
          throw new Error('rider missing from riders:geo after ping');
        }
        const [storedLng, storedLat] = pos[0].map(Number);
        if (Math.abs(storedLat - coords.lat) > 1e-4 || Math.abs(storedLng - coords.lng) > 1e-4) {
          throw new Error(`stored coords mismatch: got (${storedLat}, ${storedLng})`);
        }
        if (ttl <= 0 || ttl > 60) {
          throw new Error(`expected rider:seen TTL in (0, 60], got ${ttl}`);
        }
        return `rider_id=${riderA.id}, ttl=${ttl}s`;
      }

      return `rider_id=${riderA.id}`;
    });

    await runCheck('Boundary coordinates within Redis GEO limits return 200', async () => {
      const cases = [
        { lat: REDIS_GEO_MAX_LAT, lng: 180 },
        { lat: -REDIS_GEO_MAX_LAT, lng: -180 },
      ];
      for (const body of cases) {
        const res = await request('POST', `/api/riders/${riderA.id}/location`, {
          token: riderA.token,
          body,
        });
        if (res.status !== 200) {
          throw new Error(`boundary ${JSON.stringify(body)} expected 200, got ${res.status}: ${res.rawText}`);
        }
      }
      return `lat=+/-${REDIS_GEO_MAX_LAT}, lng=+/-180 accepted`;
    });

    await runCheck('Bad input returns 400 VALIDATION_ERROR', async () => {
      const badBodies = [
        { label: 'lat>max', body: { lat: 85.05112879, lng: 77.5946 } },
        { label: 'lat=90', body: { lat: 90, lng: 77.5946 } },
        { label: 'lat<-max', body: { lat: -85.05112879, lng: 77.5946 } },
        { label: 'lat=-90', body: { lat: -90, lng: 77.5946 } },
        { label: 'lng>180', body: { lat: 12.9716, lng: 180.0001 } },
        { label: 'lng<-180', body: { lat: 12.9716, lng: -180.0001 } },
        { label: 'string lat', body: { lat: '12.9716', lng: 77.5946 } },
        { label: 'missing lng', body: { lat: 12.9716 } },
        { label: 'empty body', body: {} },
      ];

      for (const c of badBodies) {
        const res = await request('POST', `/api/riders/${riderA.id}/location`, {
          token: riderA.token,
          body: c.body,
        });
        if (res.status !== 400 || res.body?.error?.code !== 'VALIDATION_ERROR') {
          throw new Error(`${c.label} expected 400 VALIDATION_ERROR, got ${res.status}: ${res.rawText}`);
        }
        assertErrorEnvelope(res.body, c.label);
      }

      const badIdRes = await request('POST', '/api/riders/not-a-uuid/location', {
        token: riderA.token,
        body: { lat: 12.9716, lng: 77.5946 },
      });
      if (badIdRes.status !== 400 || badIdRes.body?.error?.code !== 'VALIDATION_ERROR') {
        throw new Error(`bad uuid expected 400 VALIDATION_ERROR, got ${badIdRes.status}: ${badIdRes.rawText}`);
      }
      assertErrorEnvelope(badIdRes.body, 'bad uuid');

      return `${badBodies.length} bad bodies + invalid uuid all 400`;
    });

    await runCheck('No token and invalid token return 401', async () => {
      const noToken = await request('POST', `/api/riders/${riderA.id}/location`, {
        body: { lat: 12.9716, lng: 77.5946 },
      });
      if (noToken.status !== 401) {
        throw new Error(`no token expected 401, got ${noToken.status}: ${noToken.rawText}`);
      }
      assertErrorEnvelope(noToken.body, 'no token');

      const badToken = await request('POST', `/api/riders/${riderA.id}/location`, {
        token: 'not.a.valid.jwt',
        body: { lat: 12.9716, lng: 77.5946 },
      });
      if (badToken.status !== 401) {
        throw new Error(`bad token expected 401, got ${badToken.status}: ${badToken.rawText}`);
      }
      assertErrorEnvelope(badToken.body, 'bad token');

      return `no_token=${noToken.body.error.code}, bad_token=${badToken.body.error.code}`;
    });

    await runCheck('Wrong role returns 403', async () => {
      const roleCases = [
        { label: 'customer', token: customer.token },
        { label: 'restaurant', token: restaurant.token },
      ];
      if (adminToken) {
        roleCases.push({ label: 'admin', token: adminToken });
      }

      for (const c of roleCases) {
        const res = await request('POST', `/api/riders/${riderA.id}/location`, {
          token: c.token,
          body: { lat: 12.9716, lng: 77.5946 },
        });
        if (res.status !== 403) {
          throw new Error(`${c.label} expected 403, got ${res.status}: ${res.rawText}`);
        }
        assertErrorEnvelope(res.body, `${c.label} role`);
      }

      return `${roleCases.map((c) => `${c.label}=403`).join(', ')}`;
    });

    await runCheck("Another rider's id returns 403", async () => {
      const res = await request('POST', `/api/riders/${riderB.id}/location`, {
        token: riderA.token,
        body: { lat: 12.9716, lng: 77.5946 },
      });
      if (res.status !== 403) {
        throw new Error(`expected 403, got ${res.status}: ${res.rawText}`);
      }
      assertErrorEnvelope(res.body, 'another rider');
      return `code=${res.body.error.code}`;
    });

    await runCheck('Nearby online riders: nearest-first, radius filter, stale >60s excluded & pruned', async () => {
      if (!redisModule || !storeModule) {
        return 'skipped local Redis store test for remote target';
      }

      const { redis, ensureRedisConnected } = redisModule;
      const {
        RIDERS_GEO_KEY,
        riderLastSeenKey,
        setRiderLocations,
        findNearbyOnlineRiders,
      } = storeModule;

      await ensureRedisConnected();

      // Use a distinct city coordinate so eval actors in Bengaluru do not affect counts.
      const origin = { lat: 28.6139, lng: 77.209 };
      const staleId = randomUUID();
      const nearId = randomUUID();
      const midId = randomUUID();
      const farId = randomUUID();
      const allIds = [staleId, nearId, midId, farId];
      for (const id of allIds) cleanupRiderIds.add(id);

      await setRiderLocations([
        { riderId: staleId, lat: origin.lat + 0.001, lng: origin.lng }, // ~0.11 km (closest)
        { riderId: nearId, lat: origin.lat + 0.004, lng: origin.lng },  // ~0.44 km
        { riderId: midId, lat: origin.lat + 0.011, lng: origin.lng },   // ~1.22 km
        { riderId: farId, lat: origin.lat + 0.09, lng: origin.lng },    // ~10.0 km
      ]);

      // Verify seen key was created with a 60s TTL, then remove it to simulate >60s silence.
      const staleTtlBefore = await redis.ttl(riderLastSeenKey(staleId));
      if (staleTtlBefore <= 0 || staleTtlBefore > 60) {
        throw new Error(`expected stale rider initial TTL in (0, 60], got ${staleTtlBefore}`);
      }
      await redis.del(riderLastSeenKey(staleId));

      const nearby3km = await findNearbyOnlineRiders({
        lat: origin.lat,
        lng: origin.lng,
        radiusKm: 3,
      });
      const testNearbyIds = nearby3km.map((r) => r.riderId).filter((id) => allIds.includes(id));

      if (testNearbyIds.length !== 2 || testNearbyIds[0] !== nearId || testNearbyIds[1] !== midId) {
        throw new Error(`expected [${nearId}, ${midId}], got ${JSON.stringify(nearby3km)}`);
      }
      if (!(nearby3km.find((r) => r.riderId === nearId).distanceKm < nearby3km.find((r) => r.riderId === midId).distanceKm)) {
        throw new Error('expected distances strictly ascending');
      }

      // Expired rider must be pruned from riders:geo while online riders stay.
      const [staleScore, nearScore, midScore, farScore] = await Promise.all([
        redis.zscore(RIDERS_GEO_KEY, staleId),
        redis.zscore(RIDERS_GEO_KEY, nearId),
        redis.zscore(RIDERS_GEO_KEY, midId),
        redis.zscore(RIDERS_GEO_KEY, farId),
      ]);
      if (staleScore !== null) {
        throw new Error(`expected expired rider ${staleId} removed from ${RIDERS_GEO_KEY}, got score=${staleScore}`);
      }
      if (nearScore === null || midScore === null || farScore === null) {
        throw new Error('expected online riders to remain in riders:geo');
      }

      // Expanding radius to 15 km should include farRider last.
      const nearby15km = await findNearbyOnlineRiders({
        lat: origin.lat,
        lng: origin.lng,
        radiusKm: 15,
      });
      const test15Ids = nearby15km.map((r) => r.riderId).filter((id) => allIds.includes(id));
      if (test15Ids.join(',') !== [nearId, midId, farId].join(',')) {
        throw new Error(`expected 15km order [${nearId}, ${midId}, ${farId}], got [${test15Ids.join(', ')}]`);
      }

      // Limit should cap returned results to nearest N.
      const limited = await findNearbyOnlineRiders({
        lat: origin.lat,
        lng: origin.lng,
        radiusKm: 15,
        limit: 1,
      });
      if (limited.length !== 1 || limited[0].riderId !== nearId) {
        throw new Error(`expected limit=1 to return [${nearId}], got ${JSON.stringify(limited)}`);
      }

      // Concurrent ping vs nearby scan must never leave a freshly pinged rider absent from riders:geo.
      const raceId = randomUUID();
      cleanupRiderIds.add(raceId);
      await setRiderLocations([{ riderId: raceId, lat: origin.lat + 0.002, lng: origin.lng }]);
      for (let i = 0; i < 20; i += 1) {
        await redis.del(riderLastSeenKey(raceId));
        await Promise.all([
          setRiderLocations([{ riderId: raceId, lat: origin.lat + 0.002, lng: origin.lng }]),
          findNearbyOnlineRiders({ lat: origin.lat, lng: origin.lng, radiusKm: 3 }),
        ]);
        const [seenExists, geoScore] = await Promise.all([
          redis.exists(riderLastSeenKey(raceId)),
          redis.zscore(RIDERS_GEO_KEY, raceId),
        ]);
        if (seenExists !== 1 || geoScore === null) {
          throw new Error(`race invariant violated on iteration ${i}: seenExists=${seenExists}, geoScore=${geoScore}`);
        }
      }

      return 'order ok, radius ok, stale >60s excluded & pruned, limit ok, 20x race invariant ok';
    });

    const passedCount = results.filter((r) => r.passed).length;
    console.log(`\nSummary: ${passedCount}/${results.length} passed`);
    if (passedCount !== results.length) {
      process.exitCode = 1;
    }
  } finally {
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
  }
}

main().catch((err) => {
  console.error('Unexpected test runner error:', err.message);
  process.exit(1);
});