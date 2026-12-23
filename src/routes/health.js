import { Router } from 'express';
import { checkPostgres } from '../db/postgres.js';
import { checkRedis } from '../db/redis.js';
import { formatErrorResponse } from '../shared/errors.js';

const router = Router();

router.get('/', async (_req, res) => {
  const [pgResult, redisResult] = await Promise.allSettled([
    checkPostgres(),
    checkRedis(),
  ]);

  const checks = {
    postgres:
      pgResult.status === 'fulfilled'
        ? pgResult.value
        : { status: 'down', error: 'unreachable' },
    redis:
      redisResult.status === 'fulfilled'
        ? redisResult.value
        : { status: 'down', error: 'unreachable' },
  };

  if (pgResult.status === 'rejected') {
    console.error('Health check failed for Postgres:', pgResult.reason?.message ?? pgResult.reason);
  }
  if (redisResult.status === 'rejected') {
    console.error('Health check failed for Redis:', redisResult.reason?.message ?? redisResult.reason);
  }

  const allHealthy = pgResult.status === 'fulfilled' && redisResult.status === 'fulfilled';

  if (allHealthy) {
    return res.status(200).json({ status: 'ok', checks });
  }

  return res
    .status(503)
    .json(
      formatErrorResponse(
        'SERVICE_UNAVAILABLE',
        'One or more dependencies are unavailable',
        checks,
      ),
    );
});

export default router;
