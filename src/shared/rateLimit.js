import net from 'node:net';
import { env } from '../config/env.js';
import { ensureRedisConnected, redis, withRedisTimeout } from '../db/redis.js';
import { AppError } from './errors.js';

export const RATE_LIMIT_WINDOW_MS = 60_000;
export const RATE_LIMIT_TIMEOUT_MS = 500;
export const RATE_LIMIT_KEY_PREFIX = 'ratelimit:';

/**
 * Atomic fixed-window counter: increments the key, sets PEXPIRE only if the key
 * has no TTL (pttl < 0), and returns { count, pttl }.
 */
const RATE_LIMIT_LUA = `
local count = redis.call('INCR', KEYS[1])
local pttl = redis.call('PTTL', KEYS[1])
if pttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  pttl = tonumber(ARGV[1])
end
return { count, pttl }
`;

if (typeof redis.checkRateLimit !== 'function') {
  redis.defineCommand('checkRateLimit', {
    numberOfKeys: 1,
    lua: RATE_LIMIT_LUA,
  });
}

/**
 * Returns CF-Connecting-IP when it is a single valid IPv4/IPv6 address,
 * otherwise falls back to Express's req.ip. Never reads X-Forwarded-For directly.
 */
export function getClientIp(req) {
  const cfIp = req.get('cf-connecting-ip')?.trim();
  if (cfIp && net.isIP(cfIp) !== 0) {
    return cfIp;
  }
  return req.ip || 'unknown';
}

export function createRateLimiter({
  route,
  limit,
  keyGenerator = getClientIp,
  windowMs = RATE_LIMIT_WINDOW_MS,
  timeoutMs = RATE_LIMIT_TIMEOUT_MS,
}) {
  return async function rateLimitMiddleware(req, res, next) {
    if (!env.RATE_LIMIT_ENABLED) {
      return next();
    }

    const identifier = keyGenerator(req);
    if (!identifier) {
      console.warn(`Rate limit skipped for route=${route}: missing identifier`);
      return next();
    }

    const key = `${RATE_LIMIT_KEY_PREFIX}${route}:${identifier}`;

    let result;
    try {
      const start = Date.now();
      result = await withRedisTimeout(
        (async () => {
          const remainingMs = Math.max(1, timeoutMs - (Date.now() - start));
          await ensureRedisConnected(remainingMs);
          return redis.checkRateLimit(key, windowMs);
        })(),
        timeoutMs,
        'Rate limit check',
      );
    } catch {
      console.warn(`Rate limit unavailable for route=${route}; failing open`);
      return next();
    }

    const count = Number(result?.[0]);
    const pttl = Number(result?.[1]);
    if (!Number.isFinite(count) || !Number.isFinite(pttl)) {
      console.warn(`Rate limit returned invalid result for route=${route}; failing open`);
      return next();
    }

    const resetSeconds = Math.max(1, Math.ceil(pttl / 1000));
    const remaining = Math.max(0, limit - count);

    res.set('X-RateLimit-Limit', String(limit));
    res.set('X-RateLimit-Remaining', String(remaining));
    res.set('X-RateLimit-Reset', String(resetSeconds));

    if (count > limit) {
      res.set('Retry-After', String(resetSeconds));
      return next(
        AppError.tooManyRequests(
          'Too many requests. Please try again later.',
          'RATE_LIMITED',
          { retryAfterSeconds: resetSeconds },
        ),
      );
    }

    return next();
  };
}
