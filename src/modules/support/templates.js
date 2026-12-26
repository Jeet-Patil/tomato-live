import { DELAY_REASON_CODES } from './delayReasons.js';

function formatMinutes(minutes) {
  if (!Number.isFinite(minutes) || minutes < 0) return null;
  if (minutes < 1) return 'less than 1 minute';
  return minutes === 1 ? '1 minute' : `${minutes} minutes`;
}

function formatEta(eta, { redisAvailable }) {
  if (!eta || !Number.isFinite(eta.seconds)) {
    return null;
  }

  const etaMinutes = Math.max(1, Math.round(eta.seconds / 60));
  const durationLabel =
    eta.seconds < 30 ? 'less than 1 minute' : formatMinutes(etaMinutes);

  if (!redisAvailable) {
    return `Live rider location is unavailable right now, so the estimated arrival is roughly ${durationLabel} without live tracking.`;
  }

  if (eta.stale) {
    return `Estimated arrival is roughly ${durationLabel}, based on incomplete or stale rider location data.`;
  }

  return `Estimated arrival is about ${durationLabel}.`;
}

function describeDelay(facts) {
  const { status, delay, redis_available: redisAvailable } = facts;
  const elapsedLabel = formatMinutes(delay.minutes_in_stage);
  const inStageClause = elapsedLabel ? ` (${elapsedLabel} in this stage)` : '';

  switch (delay.reason_code) {
    case DELAY_REASON_CODES.PAYMENT_PENDING: {
      if (status.payment_status === 'FAILED') {
        return `It is delayed because payment failed${inStageClause}.`;
      }
      return `It is delayed because payment has not been confirmed yet${inStageClause}.`;
    }
    case DELAY_REASON_CODES.RESTAURANT_NOT_ACCEPTED:
      return `Payment succeeded, but the order is delayed because the restaurant has not accepted it yet${inStageClause}.`;
    case DELAY_REASON_CODES.KITCHEN_DELAY:
      return `It is delayed because the restaurant is still preparing the order${inStageClause}.`;
    case DELAY_REASON_CODES.NO_RIDER_AVAILABLE:
      return `The order is ready, but it is delayed because no rider has been assigned yet${inStageClause}.`;
    case DELAY_REASON_CODES.RIDER_LOCATION_UNAVAILABLE:
      return `A rider is assigned, but live rider location is currently unavailable${inStageClause}.`;
    case DELAY_REASON_CODES.AWAITING_PICKUP:
      return `The order is ready and a rider is assigned, but it is delayed awaiting pickup at the restaurant${inStageClause}.`;
    case DELAY_REASON_CODES.SLOW_DELIVERY:
      return `The order has been picked up, and delivery is taking longer than estimated${inStageClause}.`;
    case DELAY_REASON_CODES.ON_TIME: {
      if (!redisAvailable && status.rider_assigned) {
        return elapsedLabel
          ? `No stage delay is detected from order timestamps${inStageClause}, though live rider location is temporarily unavailable.`
          : 'No stage delay is detected from order timestamps; exact time in this stage is unavailable, and live rider location is temporarily unavailable.';
      }
      return elapsedLabel
        ? `It is currently on time (${elapsedLabel} in this stage).`
        : 'It is currently on time, though exact time in this stage is unavailable.';
    }
    case DELAY_REASON_CODES.NOT_APPLICABLE:
      return 'Delay tracking does not apply because this order is closed.';
    default:
      return 'Delay status is currently unknown.';
  }
}

function describeStatus(status, timeline) {
  const restaurantPrefix = status.restaurant_name
    ? `Your order from ${status.restaurant_name}`
    : 'Your order';

  switch (status.status) {
    case 'PLACED': {
      const paymentText =
        status.payment_status === 'SUCCEEDED'
          ? 'payment succeeded and it is waiting for restaurant acceptance'
          : status.payment_status === 'FAILED'
            ? 'payment failed'
            : 'payment is pending';
      return `${restaurantPrefix} is currently PLACED (${paymentText}).`;
    }
    case 'ACCEPTED':
      return status.rider_assigned
        ? `${restaurantPrefix} is currently ACCEPTED and being prepared, with a rider assigned.`
        : `${restaurantPrefix} is currently ACCEPTED and being prepared; no rider is assigned yet.`;
    case 'READY':
      return status.rider_assigned
        ? `${restaurantPrefix} is currently READY for pickup with a rider assigned.`
        : `${restaurantPrefix} is currently READY and waiting for a rider to be assigned.`;
    case 'PICKED_UP':
      return status.rider_assigned
        ? `${restaurantPrefix} is currently PICKED_UP and on the way.`
        : `${restaurantPrefix} is currently PICKED_UP.`;
    case 'DELIVERED':
      return status.delivered_at
        ? `${restaurantPrefix} is DELIVERED (delivered at ${status.delivered_at}).`
        : `${restaurantPrefix} is DELIVERED (delivery time is unavailable).`;
    case 'CANCELLED': {
      const cancelEvent = Array.isArray(timeline)
        ? [...timeline].reverse().find((ev) => ev.to_status === 'CANCELLED')
        : null;
      const parts = [];
      parts.push(
        status.cancelled_at
          ? `cancelled at ${status.cancelled_at}`
          : 'cancellation time is unavailable',
      );
      if (status.payment_status === 'REFUNDED') {
        parts.push('payment was refunded');
      } else if (status.payment_status) {
        parts.push(`payment status is ${status.payment_status}`);
      }
      if (cancelEvent?.reason) {
        parts.push(`reason: ${cancelEvent.reason}`);
      }
      return `${restaurantPrefix} is CANCELLED (${parts.join('; ')}).`;
    }
    default:
      return `${restaurantPrefix} status is currently unknown.`;
  }
}

/**
 * Builds a grounded plain-English answer strictly from verified tool facts.
 * Never states a status, time, ETA, or cause absent from `facts`.
 */
export function buildTemplateAnswer({ question = '', facts }) {
  const { status, timeline, eta, redis_available: redisAvailable } = facts;
  const statusSentence = describeStatus(status, timeline);

  if (status.status === 'DELIVERED' || status.status === 'CANCELLED') {
    return `${statusSentence} There is no active ETA or live delay.`;
  }

  const delaySentence = describeDelay(facts);
  const etaSentence = formatEta(eta, { redisAvailable }) ?? 'ETA is currently unavailable.';

  const normalizedQ = typeof question === 'string' ? question.toLowerCase() : '';
  const asksAboutDelay = /\b(late|delay|delayed|slow|why|wait|waiting|stuck|taking)\b/.test(
    normalizedQ,
  );
  const asksAboutEta = /\b(eta|when|arrive|arrival|how long|minutes)\b/.test(normalizedQ);

  if (asksAboutDelay) {
    return `${statusSentence} ${delaySentence} ${etaSentence}`;
  }
  if (asksAboutEta) {
    return `${statusSentence} ${etaSentence} ${delaySentence}`;
  }

  return `${statusSentence} ${etaSentence} ${delaySentence}`;
}
