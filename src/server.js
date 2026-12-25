import { env } from './config/env.js';
import { createApp } from './app.js';
import { runMigrations } from './db/migrate.js';
import { closePostgres } from './db/postgres.js';
import { closeRedis } from './db/redis.js';
import { closeDispatchQueue } from './modules/dispatch/queue.js';
import { startDispatchWorker } from './modules/dispatch/worker.js';
import { closeTrackingPubSub } from './modules/tracking/tracking.pubsub.js';
import { closeTrackingStreams } from './modules/tracking/tracking.service.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

let server = null;
let dispatchWorker = null;
let shuttingDown = false;

function closeHttpServer(httpServer) {
  return new Promise((resolve, reject) => {
    if (!httpServer) {
      resolve();
      return;
    }

    httpServer.close((err) => {
      if (err) {
        reject(err);
      } else {
        resolve();
      }
    });

    if (typeof httpServer.closeIdleConnections === 'function') {
      httpServer.closeIdleConnections();
    }
  });
}

async function shutdown(signal, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}, shutting down gracefully...`);

  const forceExitTimer = setTimeout(() => {
    console.error(`Graceful shutdown timed out after ${SHUTDOWN_TIMEOUT_MS}ms; forcing exit.`);
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExitTimer.unref();

  let hasError = exitCode !== 0;

  // 0. Close open SSE tracking streams before server.close() so shutdown does not hang.
  closeTrackingStreams();

  // 1. Stop accepting new HTTP requests.
  try {
    await closeHttpServer(server);
  } catch (err) {
    hasError = true;
    console.error('Error closing HTTP server:', err);
  }

  // 2. Stop the BullMQ worker and let in-flight jobs finish before closing shared connections.
  if (dispatchWorker) {
    try {
      await dispatchWorker.close();
    } catch (err) {
      hasError = true;
      console.error('Error closing dispatch worker:', err);
    }
  }

  // 3. Close tracking subscriber, dispatch queue producer, Postgres pool, and shared Redis client.
  const depResults = await Promise.allSettled([
    closeTrackingPubSub(),
    closeDispatchQueue(),
    closePostgres(),
    closeRedis(),
  ]);
  for (const result of depResults) {
    if (result.status === 'rejected') {
      hasError = true;
      console.error('Error during dependency shutdown:', result.reason);
    }
  }

  clearTimeout(forceExitTimer);
  process.exit(hasError ? 1 : 0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

async function start() {
  // Safe to run on every deploy (uses advisory xact lock + schema_migrations tracking).
  // When there are no .sql files yet, this returns immediately without touching Postgres.
  await runMigrations();

  const app = createApp();

  server = app.listen(env.PORT, env.HOST, () => {
    console.log(`Tomato Live API listening on http://${env.HOST}:${env.PORT} (${env.NODE_ENV})`);
  });

  server.on('error', (err) => {
    console.error('HTTP server error:', err);
    shutdown('server_error', 1);
  });

  dispatchWorker = startDispatchWorker();
}

start().catch((err) => {
  console.error('Failed to start server:', err);
  shutdown('startup_error', 1);
});
