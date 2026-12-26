import {
  ensureRedisConnected,
  redis,
  REDIS_OP_TIMEOUT_MS,
  withRedisTimeout,
} from '../../db/redis.js';

export const RIDERS_GEO_KEY = 'riders:geo';
export const RIDER_LAST_SEEN_PREFIX = 'rider:seen:';
export const RIDER_LOCATION_TTL_SECONDS = 60;
// Redis GEO uses Web Mercator projection, which restricts latitude to roughly +/-85.05112878.
export const REDIS_GEO_MAX_LAT = 85.05112878;

export function riderLastSeenKey(riderId) {
  return `${RIDER_LAST_SEEN_PREFIX}${riderId}`;
}

export function riderLocationChannel(riderId) {
  return `rider:${riderId}:location`;
}

/**
 * Atomically queries candidates within radius (nearest first), keeps only riders
 * whose rider:seen:<id> key still exists, and removes expired members from riders:geo.
 *
 * Paired with MULTI/EXEC writes in setRiderLocations(), both operations are atomic on
 * Redis's single thread, so a rider who pings again can never be removed after setting
 * their new location and seen marker.
 */
const FIND_NEARBY_ONLINE_RIDERS_LUA = `
local candidates = redis.call(
  'GEOSEARCH',
  KEYS[1],
  'FROMLONLAT', ARGV[1], ARGV[2],
  'BYRADIUS', ARGV[3], 'KM',
  'ASC',
  'WITHDIST',
  'WITHCOORD'
)

local seenPrefix = ARGV[4]
local limit = tonumber(ARGV[5]) or 0
local online = {}
local stale = {}

for i = 1, #candidates do
  local entry = candidates[i]
  local riderId = entry[1]
  local dist = entry[2]
  local coord = entry[3]

  if redis.call('EXISTS', seenPrefix .. riderId) == 1 then
    if limit == 0 or #online < limit then
      online[#online + 1] = { riderId, dist, coord[1], coord[2] }
    end
  else
    stale[#stale + 1] = riderId
  end
end

for i = 1, #stale, 500 do
  local batchEnd = math.min(i + 499, #stale)
  redis.call('ZREM', KEYS[1], unpack(stale, i, batchEnd))
end

return online
`;

if (typeof redis.findNearbyOnlineRiders !== 'function') {
  redis.defineCommand('findNearbyOnlineRiders', {
    numberOfKeys: 1,
    lua: FIND_NEARBY_ONLINE_RIDERS_LUA,
  });
}

function assertValidCoordinates(lat, lng) {
  if (!Number.isFinite(lat) || lat < -REDIS_GEO_MAX_LAT || lat > REDIS_GEO_MAX_LAT) {
    throw new RangeError(`lat must be between -${REDIS_GEO_MAX_LAT} and ${REDIS_GEO_MAX_LAT}`);
  }
  if (!Number.isFinite(lng) || lng < -180 || lng > 180) {
    throw new RangeError('lng must be between -180 and 180');
  }
}

/**
 * Adds or updates one or more rider locations in Redis GEO, refreshes each rider's
 * 60-second online marker, and publishes `{lat, lng, recorded_at}` on
 * `rider:<riderId>:location` — all atomically in a single MULTI/EXEC round-trip.
 *
 * Note: Redis GEOADD expects (longitude, latitude, member).
 */
export async function setRiderLocations(entries) {
  if (entries.length === 0) return;

  await ensureRedisConnected();

  const nowMs = Date.now();
  const nowStr = String(nowMs);
  const recordedAt = new Date(nowMs).toISOString();
  const multi = redis.multi();

  for (const { riderId, lat, lng } of entries) {
    multi.geoadd(RIDERS_GEO_KEY, lng, lat, riderId);
    multi.set(riderLastSeenKey(riderId), nowStr, 'EX', RIDER_LOCATION_TTL_SECONDS);
    multi.publish(
      riderLocationChannel(riderId),
      JSON.stringify({ lat, lng, recorded_at: recordedAt }),
    );
  }

  const results = await withRedisTimeout(
    multi.exec(),
    REDIS_OP_TIMEOUT_MS,
    'Redis location write',
  );
  if (!results) {
    throw new Error('Redis transaction returned no results');
  }

  for (const [err] of results) {
    if (err) throw err;
  }
}

function parseRiderLocationPair(riderId, geoResult, seenResult) {
  const [geoErr, geoReply] = geoResult;
  const [seenErr, seenVal] = seenResult;
  if (geoErr) throw geoErr;
  if (seenErr) throw seenErr;

  const coord = Array.isArray(geoReply) ? geoReply[0] : null;
  if (!coord || coord.length < 2) {
    return null;
  }

  const lng = Number(coord[0]);
  const lat = Number(coord[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return null;
  }

  const seenMs = seenVal !== null ? Number(seenVal) : NaN;
  const isFresh = seenVal !== null && Number.isFinite(seenMs);

  return {
    rider_id: riderId,
    lat,
    lng,
    recorded_at: isFresh ? new Date(seenMs).toISOString() : null,
    stale: !isFresh,
  };
}

/**
 * Reads a rider's last known position and freshness from Redis in a single MULTI/EXEC round-trip.
 * Returns null if the rider has no stored position (never pinged or already pruned).
 * If `rider:seen:<id>` has expired, returns the last known coordinates with `stale: true`.
 */
export async function getRiderLocation(riderId) {
  await ensureRedisConnected();

  const multi = redis.multi();
  multi.geopos(RIDERS_GEO_KEY, riderId);
  multi.get(riderLastSeenKey(riderId));

  const results = await withRedisTimeout(
    multi.exec(),
    REDIS_OP_TIMEOUT_MS,
    'Redis location read',
  );
  if (!results) {
    throw new Error('Redis transaction returned no results');
  }

  return parseRiderLocationPair(riderId, results[0], results[1]);
}

/**
 * Reads last known positions for multiple riders in a single MULTI/EXEC round-trip.
 * Returns a Map from riderId to `{ rider_id, lat, lng, recorded_at, stale }` or `null`.
 */
export async function getRiderLocations(riderIds) {
  const uniqueIds = Array.from(new Set(riderIds.filter(Boolean)));
  const locations = new Map();
  if (uniqueIds.length === 0) {
    return locations;
  }

  await ensureRedisConnected();

  const multi = redis.multi();
  for (const riderId of uniqueIds) {
    multi.geopos(RIDERS_GEO_KEY, riderId);
    multi.get(riderLastSeenKey(riderId));
  }

  const results = await withRedisTimeout(
    multi.exec(),
    REDIS_OP_TIMEOUT_MS,
    'Redis batch location read',
  );
  if (!results) {
    throw new Error('Redis transaction returned no results');
  }

  for (let i = 0; i < uniqueIds.length; i += 1) {
    const riderId = uniqueIds[i];
    locations.set(riderId, parseRiderLocationPair(riderId, results[i * 2], results[i * 2 + 1]));
  }

  return locations;
}

/**
 * Finds online riders within `radiusKm` of `(lat, lng)`, ordered nearest first.
 * Riders whose `rider:seen:<id>` key has expired are excluded and pruned atomically
 * from `riders:geo` without racing against concurrent location pings.
 */
export async function findNearbyOnlineRiders({ lat, lng, radiusKm, limit = 0 }) {
  assertValidCoordinates(lat, lng);
  if (!Number.isFinite(radiusKm) || radiusKm <= 0) {
    throw new RangeError('radiusKm must be a positive finite number');
  }
  if (!Number.isInteger(limit) || limit < 0) {
    throw new RangeError('limit must be a non-negative integer');
  }

  await ensureRedisConnected();

  const rows = await withRedisTimeout(
    redis.findNearbyOnlineRiders(
      RIDERS_GEO_KEY,
      lng,
      lat,
      radiusKm,
      RIDER_LAST_SEEN_PREFIX,
      limit,
    ),
    REDIS_OP_TIMEOUT_MS,
    'Redis nearby rider query',
  );

  return rows.map(([riderId, distStr, lngStr, latStr]) => ({
    riderId,
    distanceKm: Number(distStr),
    lat: Number(latStr),
    lng: Number(lngStr),
  }));
}
