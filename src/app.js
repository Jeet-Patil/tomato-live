import express from 'express';
import { env } from './config/env.js';
import authRouter from './modules/auth/auth.routes.js';
import docsRouter, { serveOpenApiJson } from './modules/docs/docs.routes.js';
import evalRouter from './modules/eval/eval.routes.js';
import ordersRouter from './modules/orders/orders.routes.js';
import paymentsRouter from './modules/payments/payments.routes.js';
import ridersRouter from './modules/riders/riders.routes.js';
import supportRouter from './modules/support/support.routes.js';
import trackingRouter from './modules/tracking/tracking.routes.js';
import healthRouter from './routes/health.js';
import { errorHandler, notFoundHandler } from './shared/errorHandler.js';

export function createApp() {
  const app = express();

  // Root redirect: sends visitors straight to interactive API docs (no DB or Redis access).
  app.get('/', (_req, res) => {
    res.redirect(302, '/docs');
  });

  // Liveness endpoint: touches no database or Redis (safe for Render health checks / uptime pings).
  app.get('/ping', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  // OpenAPI docs & raw spec: no auth, no DB or Redis access.
  app.get('/openapi.json', serveOpenApiJson);
  app.use('/docs', docsRouter);

  // Mount payment webhooks before express.json() so raw request bytes are preserved for HMAC verification.
  app.use('/api/payments', paymentsRouter);

  app.use(express.json());

  // Readiness endpoint: checks Postgres and Redis on demand only (no background polling).
  app.use('/health', healthRouter);

  app.use('/api/auth', authRouter);
  app.use('/api/orders', trackingRouter);
  app.use('/api/orders', ordersRouter);
  app.use('/api/riders', ridersRouter);
  app.use('/api/support', supportRouter);

  if (env.ENABLE_EVAL_HOOKS) {
    app.use('/api/eval', evalRouter);
  }

  // Additional module routers will be mounted under /api/* as each feature is built.

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
