import Redis from 'ioredis';
import { env } from '../../config/env.js';
import {
  closeRedisClient,
  ensureRedisConnected,
  redis,
  withRedisTimeout,
} from '../../db/redis.js';
import { riderLocationChannel } from '../riders/riderLocation.store.js';

export { riderLocationChannel };

export const PUBLISH_TIMEOUT_MS = 1_000;
const SUBSCRIBE_TIMEOUT_MS = 2_000;
const RESUBSCRIBE_RETRY_MS = 1_000;

export function orderEventsChannel(orderId) {
  return `order:${orderId}:events`;
}

/**
 * Best-effort publish telling active tracking streams to re-read an order from Postgres.
 * Always called AFTER the database transaction commits. Never throws and times out quickly
 * so Redis outages never break or stall API requests.
 */
export async function publishOrderChanged(orderId) {
  const channel = orderEventsChannel(orderId);
  const payload = JSON.stringify({ order_id: orderId, type: 'order_changed' });

  try {
    await ensureRedisConnected(PUBLISH_TIMEOUT_MS);
    await withRedisTimeout(
      redis.publish(channel, payload),
      PUBLISH_TIMEOUT_MS,
      `Redis publish ${channel}`,
    );
    return true;
  } catch (err) {
    console.error(`Failed to publish order event for ${orderId}:`, err.message);
    return false;
  }
}

// --- Shared dedicated subscriber connection with reference-counted channels ---

let subscriber = null;
let subscriberConnectPromise = null;
let subscriberHasBeenReady = false;
let subscriberClosing = false;
let resubscribeTimer = null;

// Map<channel, { listeners: Set<Function>, isSubscribed: boolean, op: Promise<void> | null }>
const channelEntries = new Map();
// Set<() => void> notified after reconnect + resubscribe completes
const reconnectListeners = new Set();

function clearResubscribeTimer() {
  if (resubscribeTimer) {
    clearTimeout(resubscribeTimer);
    resubscribeTimer = null;
  }
}

function notifyReconnectListeners() {
  for (const listener of reconnectListeners) {
    try {
      listener();
    } catch (err) {
      console.error('Error in tracking reconnect listener:', err.message);
    }
  }
}

function notifyChannelListeners(channel, message) {
  const entry = channelEntries.get(channel);
  if (!entry) return;
  for (const listener of entry.listeners) {
    try {
      listener(message);
    } catch (err) {
      console.error(`Error in tracking listener for ${channel}:`, err.message);
    }
  }
}

function scheduleResubscribeRetry() {
  if (subscriberClosing || resubscribeTimer) return;
  resubscribeTimer = setTimeout(() => {
    resubscribeTimer = null;
    void resubscribeAllActiveChannels();
  }, RESUBSCRIBE_RETRY_MS);
  resubscribeTimer.unref?.();
}

async function resubscribeAllActiveChannels() {
  if (subscriberClosing || !subscriber || subscriber.status !== 'ready') return;

  const activeChannels = [];
  for (const [channel, entry] of channelEntries) {
    if (entry.listeners.size > 0) {
      entry.isSubscribed = false;
      activeChannels.push(channel);
    }
  }

  if (activeChannels.length === 0) {
    notifyReconnectListeners();
    return;
  }

  try {
    await withRedisTimeout(
      subscriber.subscribe(...activeChannels),
      SUBSCRIBE_TIMEOUT_MS,
      'Redis tracking resubscribe',
    );

    const orphaned = [];
    for (const channel of activeChannels) {
      const entry = channelEntries.get(channel);
      if (entry && entry.listeners.size > 0) {
        entry.isSubscribed = true;
      } else {
        orphaned.push(channel);
      }
    }

    if (orphaned.length > 0 && subscriber?.status === 'ready') {
      await withRedisTimeout(
        subscriber.unsubscribe(...orphaned),
        SUBSCRIBE_TIMEOUT_MS,
        'Redis tracking orphan unsubscribe',
      ).catch(() => {});
    }

    notifyReconnectListeners();
  } catch (err) {
    console.error('Failed to resubscribe tracking channels after reconnect:', err.message);
    scheduleResubscribeRetry();
  }
}

function getOrCreateSubscriber() {
  if (subscriber) return subscriber;

  subscriberClosing = false;
  const client = new Redis(env.REDIS_URL, {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: null,
    // Manual resubscribe on 'ready' ensures we re-read DB only AFTER SUBSCRIBE completes.
    autoResubscribe: false,
    autoResendUnfulfilledCommands: false,
    connectTimeout: SUBSCRIBE_TIMEOUT_MS,
    retryStrategy: (times) => Math.min(times * 200, 5_000),
  });

  client.on('error', (err) => {
    console.error('Redis client error (tracking-sub):', err.message);
  });

  client.on('message', (channel, message) => {
    notifyChannelListeners(channel, message);
  });

  client.on('ready', () => {
    const isReconnect = subscriberHasBeenReady;
    subscriberHasBeenReady = true;
    clearResubscribeTimer();
    if (isReconnect) {
      console.log('Tracking Redis subscriber reconnected; resubscribing active channels');
      void resubscribeAllActiveChannels();
    }
  });

  client.on('close', () => {
    for (const entry of channelEntries.values()) {
      entry.isSubscribed = false;
    }
  });

  subscriber = client;
  return client;
}

function waitForReadyEvent(conn) {
  return new Promise((resolve, reject) => {
    if (conn.status === 'ready') {
      resolve();
      return;
    }
    const onReady = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error(`Tracking subscriber closed before ready (status: ${conn.status})`));
    };
    const onEnd = () => {
      cleanup();
      reject(new Error('Tracking subscriber connection ended'));
    };
    const cleanup = () => {
      conn.off('ready', onReady);
      conn.off('close', onClose);
      conn.off('end', onEnd);
    };
    conn.once('ready', onReady);
    conn.once('close', onClose);
    conn.once('end', onEnd);
  });
}

async function ensureSubscriberConnected() {
  if (subscriberClosing) {
    throw new Error('Tracking subscriber is shutting down');
  }

  const client = getOrCreateSubscriber();
  if (client.status === 'ready') return client;

  if (client.status === 'wait') {
    if (!subscriberConnectPromise) {
      const readyWait = waitForReadyEvent(client);
      subscriberConnectPromise = Promise.all([client.connect(), readyWait]).finally(() => {
        subscriberConnectPromise = null;
      });
    }
  } else if (client.status === 'connecting' || client.status === 'connect') {
    if (!subscriberConnectPromise) {
      subscriberConnectPromise = waitForReadyEvent(client).finally(() => {
        subscriberConnectPromise = null;
      });
    }
  }

  if (subscriberConnectPromise) {
    await withRedisTimeout(
      subscriberConnectPromise,
      SUBSCRIBE_TIMEOUT_MS,
      'Redis tracking subscriber connect',
    );
    if (client.status === 'ready') return client;
  }

  throw new Error(`Tracking subscriber is not ready (status: ${client.status})`);
}

function getOrCreateChannelEntry(channel) {
  let entry = channelEntries.get(channel);
  if (!entry) {
    entry = {
      listeners: new Set(),
      isSubscribed: false,
      op: Promise.resolve(),
    };
    channelEntries.set(channel, entry);
  }
  return entry;
}

function enqueueChannelOp(entry, fn) {
  const next = entry.op.then(fn, fn);
  entry.op = next.catch(() => {});
  return next;
}

/**
 * Registers a listener notified whenever the shared subscriber reconnects
 * and finishes resubscribing active channels.
 */
export function onTrackingReconnect(listener) {
  reconnectListeners.add(listener);
  return () => {
    reconnectListeners.delete(listener);
  };
}

/**
 * Subscribes a listener to an arbitrary Redis channel using reference counting on the
 * single shared subscriber connection. Resolves only after Redis confirms SUBSCRIBE
 * (or immediately if already subscribed). Returns an idempotent unsubscribe function.
 */
function subscribeChannel(channel, listener) {
  const entry = getOrCreateChannelEntry(channel);
  entry.listeners.add(listener);

  let unsubscribed = false;

  const unsubscribe = () => {
    if (unsubscribed) return;
    unsubscribed = true;

    const current = channelEntries.get(channel);
    if (!current) return;

    current.listeners.delete(listener);
    if (current.listeners.size > 0) return;

    void enqueueChannelOp(current, async () => {
      if (current.listeners.size > 0) return;
      channelEntries.delete(channel);
      if (current.isSubscribed) {
        current.isSubscribed = false;
        if (subscriber && subscriber.status === 'ready') {
          await withRedisTimeout(
            subscriber.unsubscribe(channel),
            SUBSCRIBE_TIMEOUT_MS,
            `Redis unsubscribe ${channel}`,
          ).catch((err) => {
            console.error(`Failed to unsubscribe from ${channel}:`, err.message);
          });
        }
      }
    });
  };

  return enqueueChannelOp(entry, async () => {
    if (unsubscribed || entry.listeners.size === 0) return;
    if (entry.isSubscribed && subscriber?.status === 'ready') return;

    const client = await ensureSubscriberConnected();
    if (unsubscribed || entry.listeners.size === 0) return;
    if (entry.isSubscribed && client.status === 'ready') return;

    await withRedisTimeout(
      client.subscribe(channel),
      SUBSCRIBE_TIMEOUT_MS,
      `Redis subscribe ${channel}`,
    );
    entry.isSubscribed = true;
  })
    .then(() => unsubscribe)
    .catch((err) => {
      entry.listeners.delete(listener);
      if (entry.listeners.size === 0 && !entry.isSubscribed) {
        channelEntries.delete(channel);
      }
      throw err;
    });
}

/**
 * Subscribes a listener to `order:<orderId>:events` using reference counting on the
 * single shared subscriber connection. Resolves only after Redis confirms SUBSCRIBE
 * (or immediately if already subscribed). Returns an idempotent unsubscribe function.
 */
export function subscribeOrderEvents(orderId, listener) {
  return subscribeChannel(orderEventsChannel(orderId), listener);
}

/**
 * Subscribes a listener to `rider:<riderId>:location` using reference counting on the
 * single shared subscriber connection. Resolves only after Redis confirms SUBSCRIBE
 * (or immediately if already subscribed). Returns an idempotent unsubscribe function.
 */
export function subscribeRiderLocation(riderId, listener) {
  return subscribeChannel(riderLocationChannel(riderId), listener);
}

/**
 * Closes the shared subscriber connection during graceful shutdown.
 */
export async function closeTrackingPubSub() {
  subscriberClosing = true;
  clearResubscribeTimer();
  channelEntries.clear();
  reconnectListeners.clear();
  subscriberConnectPromise = null;
  subscriberHasBeenReady = false;

  if (subscriber) {
    const client = subscriber;
    subscriber = null;
    await closeRedisClient(client).catch(() => {});
  }
}
