import 'dotenv/config';
import { createHmac, randomUUID } from 'node:crypto';

// ---------------------------------------------------------------------------
// Configuration (env vars only; never log secrets or tokens)
// ---------------------------------------------------------------------------

function parsePositiveInt(raw, fallback, name) {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new Error(`${name} must be a positive integer (got "${raw}")`);
  }
  return n;
}

function parsePositiveNumber(raw, fallback, name) {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`${name} must be a positive number (got "${raw}")`);
  }
  return n;
}

const BASE_URL = (process.env.BASE_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET;
const ORDERS = parsePositiveInt(process.env.ORDERS, 200, 'ORDERS');
const RIDERS = parsePositiveInt(process.env.RIDERS, 100, 'RIDERS');
const DURATION_SECONDS = parsePositiveNumber(process.env.DURATION_SECONDS, 120, 'DURATION_SECONDS');
const MAX_RUNTIME_SECONDS = parsePositiveNumber(
  process.env.MAX_RUNTIME_SECONDS,
  420,
  'MAX_RUNTIME_SECONDS',
);

if (!WEBHOOK_SECRET) {
  console.error('Error: PAYMENT_WEBHOOK_SECRET env var is required.');
  process.exit(1);
}

const RIDER_CAPACITY = 2;
const PING_INTERVAL_MS = 5_000;
const OFFER_POLL_INTERVAL_MS = 2_000;
const PICKUP_DELAY_MIN_MS = 1_500;
const PICKUP_DELAY_MAX_MS = 3_500;
const DELIVER_DELAY_MIN_MS = 2_500;
const DELIVER_DELAY_MAX_MS = 5_000;
const DRAIN_TIMEOUT_MS = 45_000;
const STALL_TIMEOUT_MS = 60_000;
const PROGRESS_INTERVAL_MS = 10_000;
const WATCHDOG_INTERVAL_MS = 1_000;
const MAX_CONCURRENCY = 40;
const REQUEST_TIMEOUT_MS = 10_000;
const VERIFY_TIMEOUT_MS = 5_000;
const MAX_EVAL_RIDERS_PER_CALL = 500;
const MAX_EVAL_RESTAURANTS_PER_CALL = 100;
const MAX_EVAL_CUSTOMERS_PER_CALL = 500;
// Keep actors within ~1.4 km of the centre (dispatch radius is 5 km).
const MAX_RADIUS_OFFSET_DEG = 0.012;
const STEP_SIZE_DEG = 0.0005;

// Expected conflict codes that should not be counted as hard failures.
const EXPECTED_CONFLICT_CODES = new Set([
  'OFFER_EXPIRED',
  'OFFER_UNAVAILABLE',
  'ORDER_UNAVAILABLE',
]);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function randomBetween(min, max) {
  return min + Math.random() * (max - min);
}

function pickRandomCentre() {
  // Choose a fresh coordinate centre per run, well within Redis GEO bounds (+/-85.05).
  return {
    lat: Number(randomBetween(10, 28).toFixed(4)),
    lng: Number(randomBetween(72, 88).toFixed(4)),
  };
}

function clampOffset(offset, maxAbs) {
  if (offset > maxAbs) return maxAbs;
  if (offset < -maxAbs) return -maxAbs;
  return offset;
}

function moveRider(riderState, centre) {
  const cosLat = Math.max(0.2, Math.cos((centre.lat * Math.PI) / 180));
  const maxLngOffset = MAX_RADIUS_OFFSET_DEG / cosLat;
  const dLat = randomBetween(-STEP_SIZE_DEG, STEP_SIZE_DEG);
  const dLng = randomBetween(-STEP_SIZE_DEG, STEP_SIZE_DEG) / cosLat;

  riderState.lat = centre.lat + clampOffset(riderState.lat - centre.lat + dLat, MAX_RADIUS_OFFSET_DEG);
  riderState.lng = centre.lng + clampOffset(riderState.lng - centre.lng + dLng, maxLngOffset);
}

function signRawBody(rawBody) {
  const timestamp = Math.floor(Date.now() / 1000);
  const mac = createHmac('sha256', WEBHOOK_SECRET)
    .update(`${timestamp}.${rawBody}`, 'utf8')
    .digest('hex');
  return `t=${timestamp},v1=${mac}`;
}

function percentile(sortedValues, p) {
  if (sortedValues.length === 0) return null;
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1),
  );
  return sortedValues[idx];
}

function summarizeLatencies(values) {
  if (values.length === 0) {
    return { count: 0, p50: null, p95: null, max: null };
  }
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: Math.round(percentile(sorted, 50)),
    p95: Math.round(percentile(sorted, 95)),
    max: Math.round(sorted[sorted.length - 1]),
  };
}

function formatMs(val) {
  return val === null ? 'n/a' : `${val}ms`;
}

// ---------------------------------------------------------------------------
// Bounded concurrency limiter + cancellable timer/sleep tracking
// ---------------------------------------------------------------------------

class Semaphore {
  constructor(limit) {
    this.limit = limit;
    this.active = 0;
    this.queue = [];
  }

  async run(fn, { allowWhileStopping = false } = {}) {
    if (stopping && !allowWhileStopping) {
      return { ok: false, status: 0, body: null, errorCode: 'ABORTED', durationMs: 0, skipped: true };
    }
    if (this.active >= this.limit) {
      const proceed = await new Promise((resolve) => {
        const entry = { resolve, allowWhileStopping };
        this.queue.push(entry);
      });
      if (!proceed) {
        return { ok: false, status: 0, body: null, errorCode: 'ABORTED', durationMs: 0, skipped: true };
      }
    }
    this.active += 1;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      this.drainQueue();
    }
  }

  drainQueue() {
    while (this.queue.length > 0 && this.active < this.limit) {
      const next = this.queue.shift();
      if (stopping && !next.allowWhileStopping) {
        next.resolve(false);
      } else {
        next.resolve(true);
        break;
      }
    }
  }

  cancelPending() {
    const remaining = [];
    for (const entry of this.queue) {
      if (entry.allowWhileStopping) {
        remaining.push(entry);
      } else {
        entry.resolve(false);
      }
    }
    this.queue = remaining;
  }
}

const semaphore = new Semaphore(MAX_CONCURRENCY);
const activeTimers = new Set();
const sleepResolvers = new Set();
const runAbortController = new AbortController();
let stopping = false;

function scheduleTimeout(fn, delayMs) {
  if (stopping) return null;
  const timer = setTimeout(() => {
    activeTimers.delete(timer);
    if (!stopping) fn();
  }, Math.max(0, delayMs));
  activeTimers.add(timer);
  return timer;
}

function cancelAllTimers() {
  for (const timer of activeTimers) {
    clearTimeout(timer);
  }
  activeTimers.clear();
  for (const resolve of sleepResolvers) {
    resolve();
  }
  sleepResolvers.clear();
}

function abortableSleep(ms) {
  return new Promise((resolve) => {
    if (stopping || ms <= 0) {
      resolve();
      return;
    }
    const done = () => {
      activeTimers.delete(timer);
      sleepResolvers.delete(done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    activeTimers.add(timer);
    sleepResolvers.add(done);
  });
}

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------

const endpointMetrics = new Map();
const expectedConflictsByCode = new Map();
let unexpected5xxCount = 0;
let nonExpectedErrorCount = 0;
const unexpected5xxSamples = [];

function recordEndpointMetric(endpointKey, durationMs, statusKey, errorCode = null, isExpectedConflict = false) {
  let entry = endpointMetrics.get(endpointKey);
  if (!entry) {
    entry = {
      count: 0,
      latencies: [],
      statusCounts: new Map(),
      errorCodes: new Map(),
    };
    endpointMetrics.set(endpointKey, entry);
  }
  entry.count += 1;
  entry.latencies.push(durationMs);
  entry.statusCounts.set(statusKey, (entry.statusCounts.get(statusKey) ?? 0) + 1);
  if (errorCode) {
    entry.errorCodes.set(errorCode, (entry.errorCodes.get(errorCode) ?? 0) + 1);
    if (!isExpectedConflict && statusKey !== 'aborted') {
      nonExpectedErrorCount += 1;
    }
  }
}

function recordExpectedConflict(code) {
  expectedConflictsByCode.set(code, (expectedConflictsByCode.get(code) ?? 0) + 1);
}

async function apiRequest(
  endpointKey,
  method,
  path,
  {
    token,
    headers = {},
    body,
    rawBody,
    timeoutMs = REQUEST_TIMEOUT_MS,
    allowWhileStopping = false,
  } = {},
) {
  return semaphore.run(
    async () => {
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

      const controller = new AbortController();
      let timedOut = false;
      const onRunAbort = () => controller.abort();
      if (!allowWhileStopping) {
        if (runAbortController.signal.aborted) {
          return { ok: false, status: 0, body: null, errorCode: 'ABORTED', durationMs: 0, skipped: true };
        }
        runAbortController.signal.addEventListener('abort', onRunAbort, { once: true });
      }

      const timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, timeoutMs);

      const start = performance.now();

      try {
        const res = await fetch(`${BASE_URL}${path}`, {
          method,
          headers: reqHeaders,
          body: payload,
          signal: controller.signal,
        });

        const text = await res.text();
        const durationMs = performance.now() - start;

        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = null;
        }

        const errorCode = res.status >= 400 ? (json?.error?.code ?? `HTTP_${res.status}`) : null;
        const isExpectedConflict =
          res.status === 409 && errorCode !== null && EXPECTED_CONFLICT_CODES.has(errorCode);
        recordEndpointMetric(endpointKey, durationMs, String(res.status), errorCode, isExpectedConflict);

        if (res.status >= 500) {
          unexpected5xxCount += 1;
          if (unexpected5xxSamples.length < 10) {
            unexpected5xxSamples.push({
              endpoint: endpointKey,
              status: res.status,
              code: errorCode,
              message: json?.error?.message ?? text.slice(0, 120),
            });
          }
        }

        return { ok: res.ok, status: res.status, body: json, errorCode, durationMs };
      } catch (err) {
        const durationMs = performance.now() - start;
        if (err.name === 'AbortError' && !timedOut) {
          recordEndpointMetric(endpointKey, durationMs, 'aborted', 'ABORTED', false);
          return { ok: false, status: 0, body: null, errorCode: 'ABORTED', durationMs };
        }
        const isTimeout = err.name === 'AbortError' && timedOut;
        const statusKey = isTimeout ? 'timeout' : 'network_error';
        recordEndpointMetric(
          endpointKey,
          durationMs,
          statusKey,
          isTimeout ? 'TIMEOUT' : err.code || 'NETWORK_ERROR',
          false,
        );
        return { ok: false, status: 0, body: null, errorCode: statusKey.toUpperCase(), durationMs };
      } finally {
        clearTimeout(timeoutId);
        if (!allowWhileStopping) {
          runAbortController.signal.removeEventListener('abort', onRunAbort);
        }
      }
    },
    { allowWhileStopping },
  );
}

// ---------------------------------------------------------------------------
// Actor setup (public eval hook only, batched if above schema limits)
// ---------------------------------------------------------------------------

async function createActors(centre) {
  const restaurantCount = Math.min(Math.max(1, Math.ceil(RIDERS / 10)), MAX_EVAL_RESTAURANTS_PER_CALL);
  const customerCount = Math.min(Math.max(1, Math.ceil(ORDERS / 4)), 50, MAX_EVAL_CUSTOMERS_PER_CALL);

  const riders = [];
  const restaurants = [];
  const customers = [];

  let remRiders = RIDERS;
  let remRestaurants = restaurantCount;
  let remCustomers = customerCount;

  while (remRiders > 0 || remRestaurants > 0 || remCustomers > 0) {
    const batchRiders = Math.min(remRiders, MAX_EVAL_RIDERS_PER_CALL);
    const batchRestaurants = Math.min(remRestaurants, MAX_EVAL_RESTAURANTS_PER_CALL);
    const batchCustomers = Math.min(remCustomers, MAX_EVAL_CUSTOMERS_PER_CALL);

    const res = await apiRequest('POST /api/eval/actors', 'POST', '/api/eval/actors', {
      body: {
        riders: batchRiders,
        restaurants: batchRestaurants,
        customers: batchCustomers,
        near: centre,
        rider_capacity: RIDER_CAPACITY,
      },
      timeoutMs: 30_000,
    });

    if (res.status !== 201 || !res.body) {
      throw new Error(
        `Failed to create eval actors: status=${res.status} code=${res.errorCode ?? 'unknown'}`,
      );
    }

    riders.push(...(res.body.riders ?? []));
    restaurants.push(...(res.body.restaurants ?? []));
    customers.push(...(res.body.customers ?? []));

    remRiders -= batchRiders;
    remRestaurants -= batchRestaurants;
    remCustomers -= batchCustomers;
  }

  return { riders, restaurants, customers };
}

// ---------------------------------------------------------------------------
// Main simulation
// ---------------------------------------------------------------------------

async function main() {
  const runId = randomUUID().slice(0, 8);
  const centre = pickRandomCentre();
  const simStartMs = performance.now();

  console.log(
    `[sim:${runId}] Starting simulation against ${BASE_URL} | orders=${ORDERS}, riders=${RIDERS}, duration=${DURATION_SECONDS}s, max_runtime=${MAX_RUNTIME_SECONDS}s, centre=(${centre.lat}, ${centre.lng}), cap=${RIDER_CAPACITY}`,
  );
  console.log(
    `[sim:${runId}] Intervals: ping=${PING_INTERVAL_MS}ms, offer_poll=${OFFER_POLL_INTERVAL_MS}ms, pickup=${PICKUP_DELAY_MIN_MS}-${PICKUP_DELAY_MAX_MS}ms, deliver=${DELIVER_DELAY_MIN_MS}-${DELIVER_DELAY_MAX_MS}ms, progress=${PROGRESS_INTERVAL_MS}ms, stall_abort=${STALL_TIMEOUT_MS}ms, concurrency=${MAX_CONCURRENCY}, timeout=${REQUEST_TIMEOUT_MS}ms`,
  );

  // Order & rider tracking state
  const ordersById = new Map();
  const riderStates = new Map();
  const expiredOfferIds = new Set();
  const acceptedOfferIds = new Set();
  const inFlightOfferIds = new Set();
  const capacityBreaches = [];

  const lifecycleCounters = {
    planned: ORDERS,
    created: 0,
    paid: 0,
    restaurantAccepted: 0,
    ready: 0,
    failedBeforeReady: 0,
    assigned: 0,
    pickedUp: 0,
    delivered: 0,
  };

  let allOrdersLaunched = false;
  let drainResolve = null;
  let stopReason = null;
  let fatalError = null;
  let reportPrinted = false;
  let forceExitTimer = null;
  let lastProgressAt = simStartMs;
  const inFlightPromises = new Set();

  function markProgress() {
    lastProgressAt = performance.now();
  }

  function trackTask(promise) {
    inFlightPromises.add(promise);
    promise.finally(() => {
      inFlightPromises.delete(promise);
    });
    return promise;
  }

  function maybeResolveDrain() {
    if (!drainResolve) return;
    const finished =
      lifecycleCounters.delivered + lifecycleCounters.failedBeforeReady >= ORDERS;
    if (allOrdersLaunched && finished) {
      drainResolve();
    }
  }

  function triggerStop(reason, { abortInFlight = true, armForceExit = false } = {}) {
    if (!stopReason) {
      stopReason = reason;
    }
    if (!stopping) {
      stopping = true;
      cancelAllTimers();
      semaphore.cancelPending();
      if (abortInFlight && !runAbortController.signal.aborted) {
        runAbortController.abort();
      }
      if (drainResolve) {
        drainResolve();
      }
    }
    if (armForceExit && !forceExitTimer) {
      forceExitTimer = setTimeout(() => {
        printReport();
        process.exit(process.exitCode || 1);
      }, 6_000);
      forceExitTimer.unref?.();
    }
  }

  const onSignal = (signal) => {
    if (stopping) {
      // Second Ctrl+C exits immediately after printing report.
      console.log(`\n[sim:${runId}] Received second ${signal}, forcing exit...`);
      printReport();
      process.exit(130);
    }
    console.log(`\n[sim:${runId}] Received ${signal}, stopping cleanly and printing report...`);
    triggerStop(signal, { abortInFlight: true, armForceExit: true });
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  const serverStatusCounts = new Map();
  let serverUnassignedCount = 0;
  let serverAssignedCount = 0;
  let serverDeliveredCount = 0;
  let serverRiderMismatchCount = 0;

  function printReport() {
    if (reportPrinted) return;
    reportPrinted = true;

    const doubleAcceptOrders = [];
    const multiRiderOrders = [];
    const readyToOfferLatencies = [];
    const readyToAcceptLatencies = [];
    let maxPeakRiderLoad = 0;

    for (const rs of riderStates.values()) {
      if (rs.peakLoad > maxPeakRiderLoad) maxPeakRiderLoad = rs.peakLoad;
    }

    for (const orderRec of ordersById.values()) {
      if (orderRec.readyAt !== null && orderRec.firstSeenOfferAt !== null) {
        readyToOfferLatencies.push(Math.max(0, orderRec.firstSeenOfferAt - orderRec.readyAt));
      }
      if (orderRec.readyAt !== null && orderRec.firstAcceptAt) {
        readyToAcceptLatencies.push(Math.max(0, orderRec.firstAcceptAt - orderRec.readyAt));
      }
      if (orderRec.successfulAccepts.length > 1) {
        doubleAcceptOrders.push({
          orderId: orderRec.id,
          acceptCount: orderRec.successfulAccepts.length,
          riders: [...orderRec.acceptedRiderIds],
        });
      }
      if (orderRec.acceptedRiderIds.size > 1) {
        multiRiderOrders.push({
          orderId: orderRec.id,
          riders: [...orderRec.acceptedRiderIds],
        });
      }
    }

    const readyToOfferStats = summarizeLatencies(readyToOfferLatencies);
    const readyToAcceptStats = summarizeLatencies(readyToAcceptLatencies);
    const totalElapsedSec = ((performance.now() - simStartMs) / 1000).toFixed(1);
    const clientUnassigned = Math.max(0, lifecycleCounters.created - lifecycleCounters.assigned);

    console.log('\n================================================================');
    console.log(`SIMULATION REPORT (run=${runId}, elapsed=${totalElapsedSec}s, stop=${stopReason ?? 'completed'})`);
    console.log('================================================================');
    console.log(`Target:        ${BASE_URL}`);
    console.log(`Config:        ORDERS=${ORDERS}, RIDERS=${RIDERS}, DURATION_SECONDS=${DURATION_SECONDS}, MAX_RUNTIME_SECONDS=${MAX_RUNTIME_SECONDS}, capacity=${RIDER_CAPACITY}`);
    console.log(`Centre:        lat=${centre.lat}, lng=${centre.lng}`);
    if (fatalError) {
      console.log(`Fatal error:   ${fatalError.message}`);
    }

    console.log('\n--- Orders ---');
    console.log(`Planned:             ${lifecycleCounters.planned}`);
    console.log(`Created:             ${lifecycleCounters.created}`);
    console.log(`Paid:                ${lifecycleCounters.paid}`);
    console.log(`Restaurant ACCEPTED: ${lifecycleCounters.restaurantAccepted}`);
    console.log(`READY:               ${lifecycleCounters.ready}`);
    console.log(`Failed before READY: ${lifecycleCounters.failedBeforeReady}`);
    console.log(`Assigned (client):   ${lifecycleCounters.assigned}`);
    console.log(`Picked up (client):  ${lifecycleCounters.pickedUp}`);
    console.log(`Delivered (client):  ${lifecycleCounters.delivered}`);
    console.log(`Unassigned (client): ${clientUnassigned}`);
    if (serverStatusCounts.size > 0) {
      const statusParts = [...serverStatusCounts.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}=${v}`)
        .join(', ');
      console.log(`Server final status: ${statusParts}`);
      console.log(`Server assigned:     ${serverAssignedCount} | delivered: ${serverDeliveredCount} | unassigned: ${serverUnassignedCount}`);
    }

    console.log('\n--- Dispatch Safety Invariants ---');
    console.log(`Orders with 2+ successful accepts: ${doubleAcceptOrders.length}`);
    console.log(`Orders with 2+ distinct riders:    ${multiRiderOrders.length}`);
    console.log(`Server/client rider mismatches:    ${serverRiderMismatchCount}`);
    console.log(`Rider capacity breaches:           ${capacityBreaches.length} (peak active load: ${maxPeakRiderLoad}/${RIDER_CAPACITY})`);
    console.log(`Unexpected 5xx responses:          ${unexpected5xxCount}`);
    console.log(`Non-expected errors (4xx/net/to):  ${nonExpectedErrorCount}`);

    if (doubleAcceptOrders.length > 0) {
      console.log('  Sample double accepts:', JSON.stringify(doubleAcceptOrders.slice(0, 5)));
    }
    if (multiRiderOrders.length > 0) {
      console.log('  Sample multi-rider orders:', JSON.stringify(multiRiderOrders.slice(0, 5)));
    }
    if (capacityBreaches.length > 0) {
      console.log('  Sample capacity breaches:', JSON.stringify(capacityBreaches.slice(0, 5)));
    }
    if (unexpected5xxSamples.length > 0) {
      console.log('  Sample 5xx responses:', JSON.stringify(unexpected5xxSamples.slice(0, 5)));
    }

    console.log('\n--- Dispatch Latencies (note: polling adds delay) ---');
    console.log(`Rider offer poll interval: ${OFFER_POLL_INTERVAL_MS}ms (adds ~${OFFER_POLL_INTERVAL_MS / 2}ms avg, up to ${OFFER_POLL_INTERVAL_MS}ms polling delay)`);
    console.log(
      `READY-to-offer (n=${readyToOfferStats.count}):  p50=${formatMs(readyToOfferStats.p50)}, p95=${formatMs(readyToOfferStats.p95)}, max=${formatMs(readyToOfferStats.max)}`,
    );
    console.log(
      `READY-to-accept (n=${readyToAcceptStats.count}): p50=${formatMs(readyToAcceptStats.p50)}, p95=${formatMs(readyToAcceptStats.p95)}, max=${formatMs(readyToAcceptStats.max)}`,
    );

    console.log('\n--- Offers & Expected Conflicts ---');
    console.log(`Expired offers (observed): ${expiredOfferIds.size}`);
    if (expectedConflictsByCode.size > 0) {
      const parts = [...expectedConflictsByCode.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([code, count]) => `${code}=${count}`)
        .join(', ');
      console.log(`Handled conflicts:         ${parts}`);
    } else {
      console.log('Handled conflicts:         none');
    }

    console.log('\n--- Endpoint Latency & Status Codes ---');
    const sortedEndpoints = [...endpointMetrics.entries()].sort(([a], [b]) => a.localeCompare(b));
    for (const [endpoint, data] of sortedEndpoints) {
      const stats = summarizeLatencies(data.latencies);
      const statuses = [...data.statusCounts.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}:${v}`)
        .join(', ');
      const errors =
        data.errorCodes.size > 0
          ? ` | errors={${[...data.errorCodes.entries()].map(([k, v]) => `${k}:${v}`).join(', ')}}`
          : '';
      console.log(
        `${endpoint.padEnd(46)} n=${String(data.count).padStart(4)}  p50=${formatMs(stats.p50).padStart(6)}  p95=${formatMs(stats.p95).padStart(6)}  max=${formatMs(stats.max).padStart(6)}  [${statuses}]${errors}`,
      );
    }

    const failed =
      Boolean(fatalError) ||
      stopReason === 'MAX_RUNTIME_EXCEEDED' ||
      stopReason === 'STALLED_NO_PROGRESS_60S' ||
      doubleAcceptOrders.length > 0 ||
      multiRiderOrders.length > 0 ||
      serverRiderMismatchCount > 0 ||
      capacityBreaches.length > 0 ||
      unexpected5xxCount > 0;

    console.log('\n================================================================');
    console.log(`RESULT: ${failed ? 'FAIL' : 'PASS'}`);
    console.log('================================================================');

    if (failed) {
      process.exitCode = 1;
    }
  }

  // Hard deadline timer (never hangs past MAX_RUNTIME_SECONDS).
  const hardDeadlineTimer = setTimeout(() => {
    console.log(`\n[sim:${runId}] Hit MAX_RUNTIME_SECONDS=${MAX_RUNTIME_SECONDS}s hard deadline, aborting...`);
    triggerStop('MAX_RUNTIME_EXCEEDED', { abortInFlight: true, armForceExit: true });
  }, MAX_RUNTIME_SECONDS * 1_000);
  hardDeadlineTimer.unref?.();

  // Progress logger every 10s.
  const progressInterval = setInterval(() => {
    const elapsedSec = Math.round((performance.now() - simStartMs) / 1000);
    console.log(
      `[sim:${runId}] t=${elapsedSec}s | created=${lifecycleCounters.created}/${ORDERS} ready=${lifecycleCounters.ready} assigned=${lifecycleCounters.assigned} delivered=${lifecycleCounters.delivered} errors=${nonExpectedErrorCount} 5xx=${unexpected5xxCount}`,
    );
  }, PROGRESS_INTERVAL_MS);
  progressInterval.unref?.();

  // Stall watchdog: abort if no order lifecycle counter advances for 60s.
  const watchdogInterval = setInterval(() => {
    if (stopping) return;
    const finished =
      lifecycleCounters.delivered + lifecycleCounters.failedBeforeReady >= ORDERS;
    if (allOrdersLaunched && finished) return;
    const idleMs = performance.now() - lastProgressAt;
    if (idleMs >= STALL_TIMEOUT_MS) {
      console.log(`\n[sim:${runId}] No progress for ${Math.round(idleMs / 1000)}s, aborting run...`);
      triggerStop('STALLED_NO_PROGRESS_60S', { abortInFlight: true, armForceExit: true });
    }
  }, WATCHDOG_INTERVAL_MS);
  watchdogInterval.unref?.();

  try {
    // 1. Create actors via public eval hook
    const actors = await createActors(centre);
    if (stopping) return;

    console.log(
      `[sim:${runId}] Created actors: ${actors.riders.length} riders, ${actors.restaurants.length} restaurants, ${actors.customers.length} customers`,
    );

    for (const r of actors.riders) {
      riderStates.set(r.id, {
        id: r.id,
        token: r.token,
        capacity: r.capacity ?? RIDER_CAPACITY,
        lat: centre.lat,
        lng: centre.lng,
        activeOrderIds: new Set(),
        peakLoad: 0,
        lastSeenOfferIds: new Map(),
        totalAccepted: 0,
        totalDelivered: 0,
      });
    }

    async function completeDelivery(riderState, orderId) {
      const orderRec = ordersById.get(orderId);
      if (!orderRec) return;

      await abortableSleep(randomBetween(PICKUP_DELAY_MIN_MS, PICKUP_DELAY_MAX_MS));
      if (stopping) return;

      const pickupRes = await apiRequest(
        'POST /api/orders/:id/status (PICKED_UP)',
        'POST',
        `/api/orders/${orderId}/status`,
        {
          token: riderState.token,
          body: { status: 'PICKED_UP' },
        },
      );

      if (pickupRes.skipped) return;
      if (pickupRes.status === 200) {
        if (!orderRec.pickedUpAt) {
          orderRec.pickedUpAt = performance.now();
          orderRec.status = 'PICKED_UP';
          lifecycleCounters.pickedUp += 1;
          markProgress();
        }
      } else if (pickupRes.status === 409 && EXPECTED_CONFLICT_CODES.has(pickupRes.errorCode)) {
        recordExpectedConflict(pickupRes.errorCode);
        riderState.activeOrderIds.delete(orderId);
        return;
      } else {
        return;
      }

      await abortableSleep(randomBetween(DELIVER_DELAY_MIN_MS, DELIVER_DELAY_MAX_MS));
      if (stopping) return;

      const deliverRes = await apiRequest(
        'POST /api/orders/:id/status (DELIVERED)',
        'POST',
        `/api/orders/${orderId}/status`,
        {
          token: riderState.token,
          body: { status: 'DELIVERED' },
        },
      );

      if (deliverRes.skipped) return;
      if (deliverRes.status === 200) {
        riderState.activeOrderIds.delete(orderId);
        riderState.totalDelivered += 1;
        if (!orderRec.deliveredAt) {
          orderRec.deliveredAt = performance.now();
          orderRec.status = 'DELIVERED';
          lifecycleCounters.delivered += 1;
          markProgress();
        }
        maybeResolveDrain();
      } else if (deliverRes.status === 409 && EXPECTED_CONFLICT_CODES.has(deliverRes.errorCode)) {
        recordExpectedConflict(deliverRes.errorCode);
        riderState.activeOrderIds.delete(orderId);
      }
    }

    async function tryAcceptOffer(riderState, offer) {
      const { offer_id: offerId, order_id: orderId } = offer;
      if (
        stopping ||
        inFlightOfferIds.has(offerId) ||
        acceptedOfferIds.has(offerId) ||
        expiredOfferIds.has(offerId)
      ) {
        return;
      }

      inFlightOfferIds.add(offerId);
      try {
        const res = await apiRequest(
          'POST /api/riders/:id/offers/:offerId/accept',
          'POST',
          `/api/riders/${riderState.id}/offers/${offerId}/accept`,
          { token: riderState.token },
        );

        if (res.skipped) return;

        if (res.status === 200) {
          const acceptTime = performance.now();
          acceptedOfferIds.add(offerId);

          let orderRec = ordersById.get(orderId);
          if (!orderRec) {
            orderRec = {
              id: orderId,
              status: 'READY',
              readyAt: null,
              firstSeenOfferAt: null,
              firstAcceptAt: null,
              successfulAccepts: [],
              acceptedRiderIds: new Set(),
              pickedUpAt: null,
              deliveredAt: null,
            };
            ordersById.set(orderId, orderRec);
          }

          orderRec.successfulAccepts.push({ riderId: riderState.id, offerId, at: acceptTime });
          orderRec.acceptedRiderIds.add(riderState.id);
          if (orderRec.successfulAccepts.length === 1) {
            lifecycleCounters.assigned += 1;
            orderRec.firstAcceptAt = acceptTime;
            markProgress();
          }

          riderState.activeOrderIds.add(orderId);
          riderState.totalAccepted += 1;
          if (riderState.activeOrderIds.size > riderState.peakLoad) {
            riderState.peakLoad = riderState.activeOrderIds.size;
          }
          if (riderState.activeOrderIds.size > riderState.capacity) {
            capacityBreaches.push({
              riderId: riderState.id,
              activeLoad: riderState.activeOrderIds.size,
              capacity: riderState.capacity,
              orderId,
            });
          }

          trackTask(completeDelivery(riderState, orderId));
          return;
        }

        if (res.status === 409) {
          if (res.errorCode === 'OFFER_EXPIRED') {
            expiredOfferIds.add(offerId);
            recordExpectedConflict('OFFER_EXPIRED');
            return;
          }
          if (EXPECTED_CONFLICT_CODES.has(res.errorCode)) {
            recordExpectedConflict(res.errorCode);
            return;
          }
          if (res.errorCode === 'RIDER_AT_CAPACITY') {
            recordExpectedConflict('RIDER_AT_CAPACITY');
            capacityBreaches.push({
              riderId: riderState.id,
              activeLoad: riderState.activeOrderIds.size,
              capacity: riderState.capacity,
              orderId,
              reason: 'SERVER_REPORTED_RIDER_AT_CAPACITY',
            });
          }
        }
      } finally {
        inFlightOfferIds.delete(offerId);
      }
    }

    async function pingRiderOnce(riderState) {
      moveRider(riderState, centre);
      await apiRequest(
        'POST /api/riders/:id/location',
        'POST',
        `/api/riders/${riderState.id}/location`,
        {
          token: riderState.token,
          body: { lat: riderState.lat, lng: riderState.lng },
        },
      );
    }

    async function pollRiderOffersOnce(riderState) {
      const res = await apiRequest(
        'GET /api/riders/:id/offers',
        'GET',
        `/api/riders/${riderState.id}/offers`,
        { token: riderState.token },
      );

      if (res.skipped || res.status !== 200 || !Array.isArray(res.body?.offers)) {
        return;
      }

      const now = performance.now();
      const currentOfferIds = new Set();

      for (const offer of res.body.offers) {
        if (stopping) break;
        currentOfferIds.add(offer.offer_id);

        const orderRec = ordersById.get(offer.order_id);
        if (orderRec && orderRec.firstSeenOfferAt === null) {
          orderRec.firstSeenOfferAt = now;
        }

        if (!riderState.lastSeenOfferIds.has(offer.offer_id)) {
          riderState.lastSeenOfferIds.set(offer.offer_id, offer.order_id);
        }

        if (
          !inFlightOfferIds.has(offer.offer_id) &&
          !acceptedOfferIds.has(offer.offer_id) &&
          !expiredOfferIds.has(offer.offer_id)
        ) {
          trackTask(tryAcceptOffer(riderState, offer));
        }
      }

      for (const [prevOfferId] of riderState.lastSeenOfferIds) {
        if (!currentOfferIds.has(prevOfferId)) {
          if (!acceptedOfferIds.has(prevOfferId) && !inFlightOfferIds.has(prevOfferId)) {
            expiredOfferIds.add(prevOfferId);
          }
          riderState.lastSeenOfferIds.delete(prevOfferId);
        }
      }
    }

    // Initial ping for all riders so everyone is online before orders begin.
    await Promise.all([...riderStates.values()].map((rs) => pingRiderOnce(rs)));
    if (stopping) return;
    console.log(`[sim:${runId}] Initial rider pings complete.`);
    markProgress();

    // Start staggered periodic ping (5s) and offer poll loops per rider.
    for (const rs of riderStates.values()) {
      const startPingLoop = () => {
        if (stopping) return;
        trackTask(
          pingRiderOnce(rs).finally(() => {
            if (!stopping) scheduleTimeout(startPingLoop, PING_INTERVAL_MS);
          }),
        );
      };
      scheduleTimeout(startPingLoop, randomBetween(0, PING_INTERVAL_MS));

      const startPollLoop = () => {
        if (stopping) return;
        trackTask(
          pollRiderOffersOnce(rs).finally(() => {
            if (!stopping) scheduleTimeout(startPollLoop, OFFER_POLL_INTERVAL_MS);
          }),
        );
      };
      scheduleTimeout(startPollLoop, randomBetween(0, OFFER_POLL_INTERVAL_MS));
    }

    // 2. Launch orders spread across DURATION_SECONDS
    async function launchOrder(index) {
      if (stopping) return;
      const customer = actors.customers[index % actors.customers.length];
      const restaurant = actors.restaurants[index % actors.restaurants.length];
      const price = Number((120 + (index % 15) * 15.5).toFixed(2));
      const quantity = (index % 2) + 1;
      const deliveryLat = centre.lat + randomBetween(-MAX_RADIUS_OFFSET_DEG, MAX_RADIUS_OFFSET_DEG);
      const deliveryLng = centre.lng + randomBetween(-MAX_RADIUS_OFFSET_DEG, MAX_RADIUS_OFFSET_DEG);

      const createRes = await apiRequest('POST /api/orders', 'POST', '/api/orders', {
        token: customer.token,
        headers: { 'Idempotency-Key': `sim-${runId}-${index}-${randomUUID()}` },
        body: {
          restaurant_id: restaurant.id,
          items: [{ name: `Sim Dish ${index % 8}`, quantity, price }],
          delivery_location: { lat: deliveryLat, lng: deliveryLng },
        },
      });

      if (createRes.skipped) return;
      if (createRes.status !== 201 || !createRes.body?.id) {
        lifecycleCounters.failedBeforeReady += 1;
        maybeResolveDrain();
        return;
      }

      const order = createRes.body;
      lifecycleCounters.created += 1;
      markProgress();

      const orderRec = {
        id: order.id,
        customerToken: customer.token,
        status: order.status,
        readyAt: null,
        firstSeenOfferAt: null,
        firstAcceptAt: null,
        successfulAccepts: [],
        acceptedRiderIds: new Set(),
        pickedUpAt: null,
        deliveredAt: null,
      };
      ordersById.set(order.id, orderRec);

      if (stopping) return;

      const rawWebhook = JSON.stringify({
        id: `evt_sim_${runId}_${index}_${randomUUID()}`,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: order.total },
      });
      const payRes = await apiRequest(
        'POST /api/payments/webhook',
        'POST',
        '/api/payments/webhook',
        {
          headers: { 'X-Signature': signRawBody(rawWebhook) },
          rawBody: rawWebhook,
        },
      );

      if (payRes.skipped) return;
      if (payRes.status !== 200) {
        lifecycleCounters.failedBeforeReady += 1;
        maybeResolveDrain();
        return;
      }
      lifecycleCounters.paid += 1;
      markProgress();

      if (stopping) return;

      const accRes = await apiRequest(
        'POST /api/orders/:id/status (ACCEPTED)',
        'POST',
        `/api/orders/${order.id}/status`,
        {
          token: restaurant.token,
          body: { status: 'ACCEPTED' },
        },
      );

      if (accRes.skipped) return;
      if (accRes.status !== 200) {
        lifecycleCounters.failedBeforeReady += 1;
        maybeResolveDrain();
        return;
      }
      orderRec.status = 'ACCEPTED';
      lifecycleCounters.restaurantAccepted += 1;
      markProgress();

      if (stopping) return;

      const readyRes = await apiRequest(
        'POST /api/orders/:id/status (READY)',
        'POST',
        `/api/orders/${order.id}/status`,
        {
          token: restaurant.token,
          body: { status: 'READY' },
        },
      );

      if (readyRes.skipped) return;
      if (readyRes.status !== 200) {
        lifecycleCounters.failedBeforeReady += 1;
        maybeResolveDrain();
        return;
      }
      orderRec.status = 'READY';
      orderRec.readyAt = performance.now();
      lifecycleCounters.ready += 1;
      markProgress();
    }

    const durationMs = DURATION_SECONDS * 1_000;
    const orderSpacingMs = ORDERS > 1 ? durationMs / ORDERS : 0;

    for (let i = 0; i < ORDERS; i += 1) {
      const targetOffsetMs = i * orderSpacingMs;
      scheduleTimeout(() => {
        trackTask(launchOrder(i));
      }, targetOffsetMs);
    }

    await abortableSleep(durationMs + 250);
    allOrdersLaunched = true;

    // 3. Drain phase
    if (!stopping && lifecycleCounters.delivered + lifecycleCounters.failedBeforeReady < ORDERS) {
      console.log(
        `[sim:${runId}] Order launch window ended. Draining remaining orders for up to ${DRAIN_TIMEOUT_MS / 1000}s...`,
      );
      await new Promise((resolve) => {
        drainResolve = resolve;
        maybeResolveDrain();
        scheduleTimeout(() => {
          if (drainResolve === resolve) {
            stopReason = 'DRAIN_TIMEOUT';
            resolve();
          }
        }, DRAIN_TIMEOUT_MS);
      });
      drainResolve = null;
    }

    if (!stopReason) {
      stopReason = 'COMPLETED';
    }
  } catch (err) {
    fatalError = err;
    if (!stopReason) stopReason = 'ERROR';
  } finally {
    stopping = true;
    clearTimeout(hardDeadlineTimer);
    clearInterval(progressInterval);
    clearInterval(watchdogInterval);
    cancelAllTimers();
    semaphore.cancelPending();

    if (inFlightPromises.size > 0) {
      await Promise.race([
        Promise.allSettled([...inFlightPromises]),
        new Promise((r) => setTimeout(r, 3_000)),
      ]);
    }

    // 4. Authoritative status check via GET /api/orders/:id (only on normal/drain stop)
    const shouldVerify =
      stopReason === 'COMPLETED' || stopReason === 'DRAIN_TIMEOUT';
    const ordersToVerify = shouldVerify
      ? [...ordersById.values()].filter((o) => o.customerToken)
      : [];

    if (ordersToVerify.length > 0) {
      console.log(
        `[sim:${runId}] Verifying final state for ${ordersToVerify.length} orders via GET /api/orders/:id...`,
      );
      await Promise.all(
        ordersToVerify.map(async (orderRec) => {
          const res = await apiRequest(
            'GET /api/orders/:id',
            'GET',
            `/api/orders/${orderRec.id}`,
            {
              token: orderRec.customerToken,
              timeoutMs: VERIFY_TIMEOUT_MS,
              allowWhileStopping: true,
            },
          );
          if (res.status === 200 && res.body) {
            const s = res.body.status;
            serverStatusCounts.set(s, (serverStatusCounts.get(s) ?? 0) + 1);
            if (s === 'DELIVERED') serverDeliveredCount += 1;
            if (res.body.rider_id) {
              serverAssignedCount += 1;
              if (
                orderRec.acceptedRiderIds.size > 0 &&
                !orderRec.acceptedRiderIds.has(res.body.rider_id)
              ) {
                serverRiderMismatchCount += 1;
              }
            } else if (s !== 'CANCELLED') {
              serverUnassignedCount += 1;
            }
          } else {
            serverStatusCounts.set(
              'verify_failed',
              (serverStatusCounts.get('verify_failed') ?? 0) + 1,
            );
          }
        }),
      );
    }

    if (forceExitTimer) {
      clearTimeout(forceExitTimer);
      forceExitTimer = null;
    }

    printReport();
    process.exit(process.exitCode ?? 0);
  }
}

main().catch((err) => {
  console.error('Simulation failed:', err.message);
  process.exit(1);
});
