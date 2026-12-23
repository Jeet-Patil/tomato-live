import Redis from 'ioredis';
import { env } from '../config/env.js';

export const redis = new Redis(env.REDIS_URL, {
  lazyConnect: true,
  maxRetriesPerRequest: 2,
});

redis.on('error', (err) => {
  console.error('Redis client error:', err.message);
});

/**
 * Factory for BullMQ connections.
 * BullMQ requires `maxRetriesPerRequest: null` for blocking worker commands.
 */
export function createBullMQConnection() {
  return new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
  });
}

export async function checkRedis() {
  const start = performance.now();
  if (redis.status === 'wait') {
    await redis.connect();
  }
  const reply = await redis.ping();
  if (reply !== 'PONG') {
    throw new Error(`Unexpected Redis PING reply: ${reply}`);
  }
  return {
    status: 'up',
    latencyMs: Math.round(performance.now() - start),
  };
}

export async function closeRedis() {
  if (redis.status === 'end') return;
  if (redis.status === 'ready') {
    await redis.quit();
  } else {
    redis.disconnect();
  }
}
