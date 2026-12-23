import { env } from './config/env.js';
import { createApp } from './app.js';
import { closePostgres } from './db/postgres.js';
import { closeRedis } from './db/redis.js';

const app = createApp();

const server = app.listen(env.PORT, () => {
  console.log(`Tomato Live API listening on port ${env.PORT} (${env.NODE_ENV})`);
});

let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}, shutting down gracefully...`);

  server.close(async (err) => {
    if (err) {
      console.error('Error closing HTTP server:', err);
    }

    const results = await Promise.allSettled([closePostgres(), closeRedis()]);
    for (const result of results) {
      if (result.status === 'rejected') {
        console.error('Error during dependency shutdown:', result.reason);
      }
    }

    process.exit(err ? 1 : 0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
