import { Router } from 'express';
import { env } from '../../config/env.js';
import { createRateLimiter } from '../../shared/rateLimit.js';
import { validateBody } from '../../shared/validate.js';
import { authenticate, requireRole } from '../auth/auth.middleware.js';
import { supportAskSchema } from './support.schemas.js';
import { askSupport, listDelayedOrders } from './support.service.js';

const router = Router();

const supportAskRateLimiter = createRateLimiter({
  route: 'support',
  limit: env.RATE_LIMIT_SUPPORT_PER_MIN,
  keyGenerator: (req) => req.user?.id,
});

router.post(
  '/ask',
  authenticate,
  requireRole('customer', 'admin'),
  supportAskRateLimiter,
  validateBody(supportAskSchema),
  async (req, res) => {
    const result = await askSupport({
      user: req.user,
      orderId: req.body.order_id,
      question: req.body.question,
    });
    res.status(200).json(result);
  },
);

router.get(
  '/delays',
  authenticate,
  requireRole('admin'),
  async (_req, res) => {
    const result = await listDelayedOrders();
    res.status(200).json(result);
  },
);

export default router;
