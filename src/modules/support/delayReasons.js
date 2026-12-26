import { ETA_CONSTANTS, travelSeconds } from '../tracking/eta.js';

export const DELAY_THRESHOLDS = Object.freeze({
  PAYMENT_PENDING_MINUTES: 2,
  RESTAURANT_NOT_ACCEPTED_MINUTES: 5,
  KITCHEN_DELAY_MINUTES: ETA_CONSTANTS.PREP_TIME_MINUTES,
  NO_RIDER_AVAILABLE_MINUTES: ETA_CONSTANTS.ASSIGNMENT_WAIT_MINUTES,
  AWAITING_PICKUP_MINUTES: 10,
  SLOW_DELIVERY_BUFFER_MINUTES: 10,
});

export const DELAY_REASON_CODES = Object.freeze({
  PAYMENT_PENDING: 'PAYMENT_PENDING',
  RESTAURANT_NOT_ACCEPTED: 'RESTAURANT_NOT_ACCEPTED',
  KITCHEN_DELAY: 'KITCHEN_DELAY',
  NO_RIDER_AVAILABLE: 'NO_RIDER_AVAILABLE',
  RIDER_LOCATION_UNAVAILABLE: 'RIDER_LOCATION_UNAVAILABLE',
  AWAITING_PICKUP: 'AWAITING_PICKUP',
  SLOW_DELIVERY: 'SLOW_DELIVERY',
  ON_TIME: 'ON_TIME',
  NOT_APPLICABLE: 'NOT_APPLICABLE',
});

export const TERMINAL_STATUSES = new Set(['DELIVERED', 'CANCELLED']);

function toTimestampMs(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return new Date(value).getTime();
  return NaN;
}

function hasValidCoords(point) {
  return (
    point !== null &&
    point !== undefined &&
    Number.isFinite(point.lat) &&
    Number.isFinite(point.lng)
  );
}

export function isLiveRiderLocation(riderLocation) {
  return (
    riderLocation !== null &&
    riderLocation !== undefined &&
    !riderLocation.stale &&
    Number.isFinite(riderLocation.lat) &&
    Number.isFinite(riderLocation.lng)
  );
}

function elapsedSince(startValue, nowMs) {
  const startMs = toTimestampMs(startValue);
  if (!Number.isFinite(startMs) || !Number.isFinite(nowMs)) {
    return null;
  }
  const elapsedMs = Math.max(0, nowMs - startMs);
  return {
    seconds: elapsedMs / 1_000,
    minutes: elapsedMs / 60_000,
    wholeMinutes: Math.floor(elapsedMs / 60_000),
  };
}

/**
 * Pure delay classifier with injected `now`.
 *
 * Returns `{ delayed, reason_code, minutes_in_stage }`.
 * - Terminal orders (`DELIVERED`, `CANCELLED`) return `NOT_APPLICABLE` with `minutes_in_stage: null`.
 * - When `redisAvailable` is false, `RIDER_LOCATION_UNAVAILABLE` is suppressed so Redis outages
 *   fall through to stage-duration checks instead of blaming rider tracking.
 */
export function classifyDelay({
  order,
  riderLocation = null,
  redisAvailable = true,
  now = Date.now(),
}) {
  if (!order || TERMINAL_STATUSES.has(order.status)) {
    return {
      delayed: false,
      reason_code: DELAY_REASON_CODES.NOT_APPLICABLE,
      minutes_in_stage: null,
    };
  }

  const nowMs = toTimestampMs(now);
  const hasRider = Boolean(order.rider_id);
  const liveLocation = isLiveRiderLocation(riderLocation);

  if (order.status === 'PLACED') {
    if (order.payment_status !== 'SUCCEEDED') {
      const elapsed = elapsedSince(order.created_at, nowMs);
      if (elapsed === null) {
        return { delayed: false, reason_code: DELAY_REASON_CODES.ON_TIME, minutes_in_stage: null };
      }
      const delayed = elapsed.seconds > DELAY_THRESHOLDS.PAYMENT_PENDING_MINUTES * 60;
      return {
        delayed,
        reason_code: delayed ? DELAY_REASON_CODES.PAYMENT_PENDING : DELAY_REASON_CODES.ON_TIME,
        minutes_in_stage: elapsed.wholeMinutes,
      };
    }

    const elapsed = elapsedSince(order.paid_at ?? order.created_at, nowMs);
    if (elapsed === null) {
      return { delayed: false, reason_code: DELAY_REASON_CODES.ON_TIME, minutes_in_stage: null };
    }
    const delayed = elapsed.seconds > DELAY_THRESHOLDS.RESTAURANT_NOT_ACCEPTED_MINUTES * 60;
    return {
      delayed,
      reason_code: delayed
        ? DELAY_REASON_CODES.RESTAURANT_NOT_ACCEPTED
        : DELAY_REASON_CODES.ON_TIME,
      minutes_in_stage: elapsed.wholeMinutes,
    };
  }

  if (order.status === 'ACCEPTED') {
    const elapsed = elapsedSince(order.accepted_at, nowMs);
    if (elapsed === null) {
      return { delayed: false, reason_code: DELAY_REASON_CODES.ON_TIME, minutes_in_stage: null };
    }
    const delayed = elapsed.seconds > DELAY_THRESHOLDS.KITCHEN_DELAY_MINUTES * 60;
    return {
      delayed,
      reason_code: delayed ? DELAY_REASON_CODES.KITCHEN_DELAY : DELAY_REASON_CODES.ON_TIME,
      minutes_in_stage: elapsed.wholeMinutes,
    };
  }

  if (order.status === 'READY') {
    const elapsed = elapsedSince(order.ready_at, nowMs);
    const minutesInStage = elapsed ? elapsed.wholeMinutes : null;

    if (!hasRider) {
      if (elapsed === null) {
        return { delayed: false, reason_code: DELAY_REASON_CODES.ON_TIME, minutes_in_stage: null };
      }
      const delayed = elapsed.seconds > DELAY_THRESHOLDS.NO_RIDER_AVAILABLE_MINUTES * 60;
      return {
        delayed,
        reason_code: delayed ? DELAY_REASON_CODES.NO_RIDER_AVAILABLE : DELAY_REASON_CODES.ON_TIME,
        minutes_in_stage: minutesInStage,
      };
    }

    if (redisAvailable && !liveLocation) {
      return {
        delayed: true,
        reason_code: DELAY_REASON_CODES.RIDER_LOCATION_UNAVAILABLE,
        minutes_in_stage: minutesInStage,
      };
    }

    if (elapsed !== null && elapsed.seconds > DELAY_THRESHOLDS.AWAITING_PICKUP_MINUTES * 60) {
      return {
        delayed: true,
        reason_code: DELAY_REASON_CODES.AWAITING_PICKUP,
        minutes_in_stage: minutesInStage,
      };
    }

    return {
      delayed: false,
      reason_code: DELAY_REASON_CODES.ON_TIME,
      minutes_in_stage: minutesInStage,
    };
  }

  if (order.status === 'PICKED_UP') {
    const elapsed = elapsedSince(order.picked_up_at, nowMs);
    const minutesInStage = elapsed ? elapsed.wholeMinutes : null;

    if (hasRider && redisAvailable && !liveLocation) {
      return {
        delayed: true,
        reason_code: DELAY_REASON_CODES.RIDER_LOCATION_UNAVAILABLE,
        minutes_in_stage: minutesInStage,
      };
    }

    if (
      elapsed !== null &&
      hasValidCoords(order.restaurant_location) &&
      hasValidCoords(order.delivery_location)
    ) {
      const thresholdSeconds =
        travelSeconds(order.restaurant_location, order.delivery_location) +
        DELAY_THRESHOLDS.SLOW_DELIVERY_BUFFER_MINUTES * 60;
      if (elapsed.seconds > thresholdSeconds) {
        return {
          delayed: true,
          reason_code: DELAY_REASON_CODES.SLOW_DELIVERY,
          minutes_in_stage: minutesInStage,
        };
      }
    }

    return {
      delayed: false,
      reason_code: DELAY_REASON_CODES.ON_TIME,
      minutes_in_stage: minutesInStage,
    };
  }

  return {
    delayed: false,
    reason_code: DELAY_REASON_CODES.ON_TIME,
    minutes_in_stage: null,
  };
}
