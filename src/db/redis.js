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
  await closeRedisClient(redis);
}
