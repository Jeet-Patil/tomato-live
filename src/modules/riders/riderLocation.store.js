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
 * Adds or updates one or more rider locations in Redis GEO and refreshes each
 * rider's 60-second online marker atomically in a single MULTI/EXEC round-trip.
 *
 * Note: Redis GEOADD expects (longitude, latitude, member).
 */
export async function setRiderLocations(entries) {
  if (entries.length === 0) return;

  await ensureRedisConnected();

  const now = String(Date.now());
  const multi = redis.multi();

  for (const { riderId, lat, lng } of entries) {
    multi.geoadd(RIDERS_GEO_KEY, lng, lat, riderId);
    multi.set(riderLastSeenKey(riderId), now, 'EX', RIDER_LOCATION_TTL_SECONDS);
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
