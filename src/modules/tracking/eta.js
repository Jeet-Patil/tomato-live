export const ETA_CONSTANTS = Object.freeze({
  EARTH_RADIUS_KM: 6_371,
  ROAD_DISTANCE_FACTOR: 1.3,
  RIDER_SPEED_KMH: 20,
  PREP_TIME_MINUTES: 15,
  PREP_TIME_SECONDS: 15 * 60,
  ASSIGNMENT_WAIT_MINUTES: 5,
  ASSIGNMENT_WAIT_SECONDS: 5 * 60,
});

const TERMINAL_STATUSES = new Set(['DELIVERED', 'CANCELLED']);
const PREP_DONE_STATUSES = new Set(['READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']);

function toRadians(degrees) {
  return (degrees * Math.PI) / 180;
}

function toTimestampMs(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return new Date(value).getTime();
  return NaN;
}

/**
 * Great-circle distance in kilometers between two `{ lat, lng }` points.
 */
export function haversineDistanceKm(from, to) {
  const dLat = toRadians(to.lat - from.lat);
  const dLng = toRadians(to.lng - from.lng);
  const lat1 = toRadians(from.lat);
  const lat2 = toRadians(to.lat);

  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const a = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));

  return ETA_CONSTANTS.EARTH_RADIUS_KM * c;
}

/**
 * Estimated travel duration in seconds using haversine distance × road factor at average rider speed.
 */
export function travelSeconds(from, to) {
  const roadKm = haversineDistanceKm(from, to) * ETA_CONSTANTS.ROAD_DISTANCE_FACTOR;
  return (roadKm / ETA_CONSTANTS.RIDER_SPEED_KMH) * 3_600;
}

/**
 * Remaining kitchen prep time in seconds.
 * Zero once READY (or later). Otherwise 15 minutes minus elapsed time since
 * `accepted_at` (or `created_at` if not yet accepted), clamped at 0.
 */
export function prepRemainingSeconds(order, now = Date.now()) {
  if (PREP_DONE_STATUSES.has(order.status)) {
    return 0;
  }

  const nowMs = toTimestampMs(now);
  const startMs = toTimestampMs(order.accepted_at ?? order.created_at);
  if (!Number.isFinite(nowMs) || !Number.isFinite(startMs)) {
    return ETA_CONSTANTS.PREP_TIME_SECONDS;
  }

  const elapsedSeconds = Math.max(0, (nowMs - startMs) / 1_000);
  return Math.max(0, ETA_CONSTANTS.PREP_TIME_SECONDS - elapsedSeconds);
}

/**
 * Computes live ETA for an order.
 * Returns null for DELIVERED or CANCELLED orders.
 *
 * Output shape: `{ seconds, arrives_at, stage: "finding_rider" | "to_restaurant" | "to_customer", stale }`
 */
export function calculateEta({ order, riderLocation = null, now = Date.now() }) {
  if (!order || TERMINAL_STATUSES.has(order.status)) {
    return null;
  }

  const nowMs = toTimestampMs(now);
  const restaurant = order.restaurant_location;
  const customer = order.delivery_location;

  const hasRider = Boolean(order.rider_id);
  const hasLocation =
    hasRider &&
    riderLocation !== null &&
    Number.isFinite(riderLocation.lat) &&
    Number.isFinite(riderLocation.lng);

  let rawSeconds;
  let stage;
  let stale = false;

  if (order.status === 'PICKED_UP' && hasRider) {
    if (hasLocation) {
      rawSeconds = travelSeconds(riderLocation, customer);
      stale = Boolean(riderLocation.stale);
    } else {
      rawSeconds = travelSeconds(restaurant, customer);
      stale = true;
    }
    stage = 'to_customer';
  } else if (hasRider) {
    const prep = prepRemainingSeconds(order, nowMs);
    const restaurantToCustomer = travelSeconds(restaurant, customer);
    if (hasLocation) {
      const riderToRestaurant = travelSeconds(riderLocation, restaurant);
      rawSeconds = Math.max(prep, riderToRestaurant) + restaurantToCustomer;
      stale = Boolean(riderLocation.stale);
    } else {
      rawSeconds = Math.max(prep, ETA_CONSTANTS.ASSIGNMENT_WAIT_SECONDS) + restaurantToCustomer;
      stale = true;
    }
    stage = 'to_restaurant';
  } else {
    const prep = prepRemainingSeconds(order, nowMs);
    const restaurantToCustomer = travelSeconds(restaurant, customer);
    rawSeconds = Math.max(prep, ETA_CONSTANTS.ASSIGNMENT_WAIT_SECONDS) + restaurantToCustomer;
    stage = 'finding_rider';
    stale = false;
  }

  const seconds = Math.max(0, Math.round(rawSeconds));
  const arrives_at = new Date(nowMs + seconds * 1_000).toISOString();

  return { seconds, arrives_at, stage, stale };
}
