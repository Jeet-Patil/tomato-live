import { redis } from '../../db/redis.js';

export const RIDERS_GEO_KEY = 'riders:geo';
export const RIDER_LOCATION_TTL_SECONDS = 60;

export function riderLastSeenKey(riderId) {
  return `rider:seen:${riderId}`;
}

async function ensureConnected() {
  if (redis.status === 'wait') {
    await redis.connect();
  }
}

/**
 * Adds or updates one or more rider locations in Redis GEO and refreshes each
 * rider's 60-second online marker in a single pipeline round-trip.
 *
 * Note: Redis GEOADD expects (longitude, latitude, member).
 */
export async function setRiderLocations(entries) {
  if (entries.length === 0) return;

  await ensureConnected();

  const now = String(Date.now());
  const pipeline = redis.pipeline();

  for (const { riderId, lat, lng } of entries) {
    pipeline.geoadd(RIDERS_GEO_KEY, lng, lat, riderId);
    pipeline.set(riderLastSeenKey(riderId), now, 'EX', RIDER_LOCATION_TTL_SECONDS);
  }

  const results = await pipeline.exec();
  if (!results) {
    throw new Error('Redis pipeline returned no results');
  }

  for (const [err] of results) {
    if (err) throw err;
  }
}
