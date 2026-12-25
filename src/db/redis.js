import Redis from 'ioredis';
import { env } from '../config/env.js';

export const REDIS_OP_TIMEOUT_MS = 2_000;

export const redis = new Redis(env.REDIS_URL, {
  lazyConnect: true,
  enableOfflineQueue: false,
  maxRetriesPerRequest: 1,
  connectTimeout: REDIS_OP_TIMEOUT_MS,
  retryStrategy: (times) => Math.min(times * 200, 2_000),
});

redis.on('error', (err) => {
  console.error('Redis client error:', err.message);
});

let connectPromise = null;

export function withRedisTimeout(promise, ms = REDIS_OP_TIMEOUT_MS, label = 'Redis operation') {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
    timer.unref?.();
  });

  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Ensures the shared Redis client is ready without hanging when Redis is down.
 * Concurrent callers on a cold connection share the same connect attempt.
 */
export async function ensureRedisConnected(timeoutMs = REDIS_OP_TIMEOUT_MS) {
  if (redis.status === 'ready') return;

  if (redis.status === 'wait') {
    if (!connectPromise) {
      connectPromise = redis.connect().finally(() => {
        connectPromise = null;
      });
    }
  }

  if (connectPromise) {
    await withRedisTimeout(connectPromise, timeoutMs, 'Redis connect');
    if (redis.status === 'ready') return;
  }

  throw new Error(`Redis is not ready (status: ${redis.status})`);
}

/**
 * Factory for BullMQ connections.
 * BullMQ requires `maxRetriesPerRequest: null` for blocking worker commands.
 */
export function createBullMQConnection(label = 'bullmq') {
  const client = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
    retryStrategy: (times) => Math.min(times * 200, 5_000),
  });

  client.on('error', (err) => {
    console.error(`Redis client error (${label}):`, err.message);
  });

  return client;
}

export async function closeRedisClient(client) {
  if (!client || client.status === 'end') return;
  if (client.status === 'ready') {
    await client.quit();
  } else {
    client.disconnect();
  }
}

export async function checkRedis() {
  const start = performance.now();
  await ensureRedisConnected();
  const reply = await withRedisTimeout(redis.ping(), REDIS_OP_TIMEOUT_MS, 'Redis PING');
  if (reply !== 'PONG') {
    throw new Error(`Unexpected Redis PING reply: ${reply}`);
  }
  return {
    status: 'up',
    latencyMs: Math.round(performance.now() - start),
  };
}

export async function closeRedis() {
  await closeRedisClient(redis);
}
