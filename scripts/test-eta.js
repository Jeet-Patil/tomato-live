import {
  calculateEta,
  ETA_CONSTANTS,
  haversineDistanceKm,
  prepRemainingSeconds,
  travelSeconds,
} from '../src/modules/tracking/eta.js';

const results = [];

function runCheck(name, fn) {
  try {
    const detail = fn();
    results.push({ name, passed: true, detail });
    console.log(`PASS: ${name}${detail ? ` — ${detail}` : ''}`);
  } catch (err) {
    results.push({ name, passed: false, detail: err.message });
    console.log(`FAIL: ${name} — ${err.message}`);
  }
}

function assertClose(actual, expected, tolerance, label) {
  if (Math.abs(actual - expected) > tolerance) {
    throw new Error(`${label}: expected ~${expected} (±${tolerance}), got ${actual}`);
  }
}

function assertEqual(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

const REST = { lat: 19.076, lng: 72.8777 };
const CUST = { lat: 19.096, lng: 72.8777 }; // ~2.224 km north
const RIDER_NEAR = { lat: 19.08, lng: 72.8777 }; // ~0.445 km north of REST
const RIDER_FAR = { lat: 19.056, lng: 72.8777 }; // ~2.224 km south of REST
const NOW = Date.parse('2026-12-26T06:00:00.000Z');

runCheck('Constants match spec', () => {
  assertEqual(ETA_CONSTANTS.ROAD_DISTANCE_FACTOR, 1.3, 'ROAD_DISTANCE_FACTOR');
  assertEqual(ETA_CONSTANTS.RIDER_SPEED_KMH, 20, 'RIDER_SPEED_KMH');
  assertEqual(ETA_CONSTANTS.PREP_TIME_SECONDS, 900, 'PREP_TIME_SECONDS');
  assertEqual(ETA_CONSTANTS.ASSIGNMENT_WAIT_SECONDS, 300, 'ASSIGNMENT_WAIT_SECONDS');
  return '1.3x, 20 km/h, 15m prep, 5m wait';
});

runCheck('haversineDistanceKm and travelSeconds', () => {
  assertEqual(haversineDistanceKm(REST, REST), 0, 'same point');
  const d1 = haversineDistanceKm(REST, CUST);
  const d2 = haversineDistanceKm(CUST, REST);
  assertClose(d1, d2, 1e-9, 'symmetry');
  // 0.02 deg latitude ≈ 2.2239 km
  assertClose(d1, 2.2239, 0.01, 'lat distance');
  const expectedTravel = ((d1 * 1.3) / 20) * 3600;
  assertClose(travelSeconds(REST, CUST), expectedTravel, 1e-6, 'travelSeconds');
  return `distance=${d1.toFixed(3)}km, travel=${expectedTravel.toFixed(1)}s`;
});

runCheck('prepRemainingSeconds uses accepted_at, falls back to created_at, 0 once READY', () => {
  const placed = {
    status: 'PLACED',
    created_at: new Date(NOW - 5 * 60_000).toISOString(),
    accepted_at: null,
  };
  assertClose(prepRemainingSeconds(placed, NOW), 10 * 60, 0.01, 'PLACED 5m elapsed');

  const accepted = {
    status: 'ACCEPTED',
    created_at: new Date(NOW - 12 * 60_000).toISOString(),
    accepted_at: new Date(NOW - 3 * 60_000).toISOString(),
  };
  assertClose(prepRemainingSeconds(accepted, NOW), 12 * 60, 0.01, 'ACCEPTED 3m elapsed');

  const overdue = {
    status: 'ACCEPTED',
    created_at: new Date(NOW - 30 * 60_000).toISOString(),
    accepted_at: new Date(NOW - 20 * 60_000).toISOString(),
  };
  assertEqual(prepRemainingSeconds(overdue, NOW), 0, 'clamped at 0');

  for (const status of ['READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']) {
    assertEqual(
      prepRemainingSeconds({ ...accepted, status }, NOW),
      0,
      `${status} prep`,
    );
  }
  return 'all status branches ok';
});

runCheck('No rider uses max(prep, 5m) + rest->cust and stage finding_rider', () => {
  const restToCust = travelSeconds(REST, CUST);

  // PLACED just now: prep=15m > 5m wait
  const freshOrder = {
    status: 'PLACED',
    rider_id: null,
    created_at: new Date(NOW).toISOString(),
    accepted_at: null,
    restaurant_location: REST,
    delivery_location: CUST,
  };
  const etaFresh = calculateEta({ order: freshOrder, riderLocation: null, now: NOW });
  assertEqual(etaFresh.stage, 'finding_rider', 'fresh stage');
  assertEqual(etaFresh.stale, false, 'fresh stale');
  assertEqual(etaFresh.seconds, Math.round(900 + restToCust), 'fresh seconds');
  assertEqual(
    etaFresh.arrives_at,
    new Date(NOW + etaFresh.seconds * 1000).toISOString(),
    'fresh arrives_at',
  );

  // READY: prep=0 < 5m wait
  const readyOrder = { ...freshOrder, status: 'READY' };
  const etaReady = calculateEta({ order: readyOrder, riderLocation: null, now: NOW });
  assertEqual(etaReady.stage, 'finding_rider', 'ready stage');
  assertEqual(etaReady.seconds, Math.round(300 + restToCust), 'ready seconds');

  return `fresh=${etaFresh.seconds}s, ready=${etaReady.seconds}s`;
});

runCheck('Rider assigned, not picked up uses max(prep, rider->rest) + rest->cust', () => {
  const restToCust = travelSeconds(REST, CUST);
  const nearToRest = travelSeconds(RIDER_NEAR, REST);
  const farToRest = travelSeconds(RIDER_FAR, REST);

  // READY (prep=0) -> rider travel dominates
  const readyAssigned = {
    status: 'READY',
    rider_id: 'rider-1',
    created_at: new Date(NOW - 10 * 60_000).toISOString(),
    accepted_at: new Date(NOW - 10 * 60_000).toISOString(),
    restaurant_location: REST,
    delivery_location: CUST,
  };
  const etaNear = calculateEta({ order: readyAssigned, riderLocation: { ...RIDER_NEAR, stale: false }, now: NOW });
  const etaFar = calculateEta({ order: readyAssigned, riderLocation: { ...RIDER_FAR, stale: false }, now: NOW });
  assertEqual(etaNear.stage, 'to_restaurant', 'near stage');
  assertEqual(etaNear.stale, false, 'near stale');
  assertEqual(etaNear.seconds, Math.round(nearToRest + restToCust), 'near seconds');
  assertEqual(etaFar.seconds, Math.round(farToRest + restToCust), 'far seconds');
  if (!(etaNear.seconds < etaFar.seconds)) {
    throw new Error(`Expected closer rider ETA (${etaNear.seconds}) < farther rider ETA (${etaFar.seconds})`);
  }

  // ACCEPTED just now (prep=900s > farToRest ~520s) -> prep dominates
  const freshAccepted = {
    ...readyAssigned,
    status: 'ACCEPTED',
    accepted_at: new Date(NOW).toISOString(),
  };
  const etaPrepDom = calculateEta({ order: freshAccepted, riderLocation: { ...RIDER_FAR, stale: false }, now: NOW });
  assertEqual(etaPrepDom.seconds, Math.round(900 + restToCust), 'prep dominates seconds');

  return `near=${etaNear.seconds}s < far=${etaFar.seconds}s, prep_dom=${etaPrepDom.seconds}s`;
});

runCheck('Unknown rider location keeps rider stage with stale=true; stale location uses last known position', () => {
  const restToCust = travelSeconds(REST, CUST);
  const nearToRest = travelSeconds(RIDER_NEAR, REST);
  const order = {
    status: 'READY',
    rider_id: 'rider-1',
    created_at: new Date(NOW).toISOString(),
    accepted_at: new Date(NOW).toISOString(),
    restaurant_location: REST,
    delivery_location: CUST,
  };

  const etaUnknown = calculateEta({ order, riderLocation: null, now: NOW });
  assertEqual(etaUnknown.stage, 'to_restaurant', 'unknown stage');
  assertEqual(etaUnknown.stale, true, 'unknown stale');
  assertEqual(etaUnknown.seconds, Math.round(300 + restToCust), 'unknown keeps no-rider estimate');

  const etaStale = calculateEta({ order, riderLocation: { ...RIDER_NEAR, stale: true }, now: NOW });
  assertEqual(etaStale.stage, 'to_restaurant', 'stale stage');
  assertEqual(etaStale.stale, true, 'stale flag');
  assertEqual(etaStale.seconds, Math.round(nearToRest + restToCust), 'stale uses last known position');

  return `unknown=${etaUnknown.seconds}s (to_restaurant, stale=true), stale=${etaStale.seconds}s (stale=true)`;
});

runCheck('PICKED_UP uses rider->cust and stage to_customer (with stale & unknown fallback)', () => {
  const riderToCust = travelSeconds(RIDER_NEAR, CUST);
  const restToCust = travelSeconds(REST, CUST);
  const order = {
    status: 'PICKED_UP',
    rider_id: 'rider-1',
    created_at: new Date(NOW).toISOString(),
    accepted_at: new Date(NOW).toISOString(),
    restaurant_location: REST,
    delivery_location: CUST,
  };

  const etaLive = calculateEta({ order, riderLocation: { ...RIDER_NEAR, stale: false }, now: NOW });
  assertEqual(etaLive.stage, 'to_customer', 'live stage');
  assertEqual(etaLive.stale, false, 'live stale');
  assertEqual(etaLive.seconds, Math.round(riderToCust), 'live seconds');

  const etaStale = calculateEta({ order, riderLocation: { ...RIDER_NEAR, stale: true }, now: NOW });
  assertEqual(etaStale.stage, 'to_customer', 'stale stage');
  assertEqual(etaStale.stale, true, 'stale flag');
  assertEqual(etaStale.seconds, Math.round(riderToCust), 'stale seconds');

  const etaUnknown = calculateEta({ order, riderLocation: null, now: NOW });
  assertEqual(etaUnknown.stage, 'to_customer', 'unknown fallback stage');
  assertEqual(etaUnknown.stale, true, 'unknown fallback stale');
  assertEqual(etaUnknown.seconds, Math.round(restToCust), 'unknown fallback uses restaurant->customer');

  return `picked_up=${etaLive.seconds}s (to_customer), unknown=${etaUnknown.seconds}s (to_customer, stale=true)`;
});

runCheck('DELIVERED and CANCELLED return null', () => {
  const base = {
    rider_id: 'rider-1',
    created_at: new Date(NOW).toISOString(),
    accepted_at: new Date(NOW).toISOString(),
    restaurant_location: REST,
    delivery_location: CUST,
  };
  assertEqual(calculateEta({ order: { ...base, status: 'DELIVERED' }, riderLocation: RIDER_NEAR, now: NOW }), null, 'DELIVERED');
  assertEqual(calculateEta({ order: { ...base, status: 'CANCELLED' }, riderLocation: RIDER_NEAR, now: NOW }), null, 'CANCELLED');
  return 'both null';
});

const passed = results.filter((r) => r.passed).length;
const failed = results.length - passed;
console.log(`\nSummary: ${passed}/${results.length} passed, ${failed} failed`);
if (failed > 0) {
  process.exitCode = 1;
}
