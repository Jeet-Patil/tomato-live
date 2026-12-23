import express from 'express';
import healthRouter from './routes/health.js';
import { errorHandler, notFoundHandler } from './shared/errorHandler.js';

export function createApp() {
  const app = express();

  app.use(express.json());

  app.use('/health', healthRouter);

  // Module routers will be mounted under /api/* as each feature is built.

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
