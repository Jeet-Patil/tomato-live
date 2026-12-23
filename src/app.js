import express from 'express';
import healthRouter from './routes/health.js';
import { errorHandler, notFoundHandler } from './shared/errorHandler.js';

export function createApp() {
  const app = express();

  // Liveness endpoint: touches no database or Redis (safe for Render health checks / uptime pings).
  app.get('/ping', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  app.use(express.json());

  // Readiness endpoint: checks Postgres and Redis on demand only (no background polling).
  app.use('/health', healthRouter);

  // Module routers will be mounted under /api/* as each feature is built.

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
