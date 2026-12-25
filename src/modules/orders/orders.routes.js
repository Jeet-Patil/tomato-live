import { Router } from 'express';
import { AppError } from '../../shared/errors.js';
import { validateBody, validateParams } from '../../shared/validate.js';
import { authenticate, requireRole } from '../auth/auth.middleware.js';
import {
  createOrderSchema,
  idempotencyKeySchema,
  orderIdParamSchema,
  updateOrderStatusSchema,
} from './orders.schemas.js';
import {
  createOrder,
  getOrderById,
  transitionOrderStatus,
} from './orders.service.js';

const router = Router();

function requireIdempotencyKey(req, _res, next) {
  const raw = req.headers['idempotency-key'];
  if (Array.isArray(raw)) {
    return next(
      AppError.badRequest(
        'Multiple Idempotency-Key headers are not allowed',
        'INVALID_IDEMPOTENCY_KEY',
      ),
    );
  }

  const parsed = idempotencyKeySchema.safeParse(raw);
  if (!parsed.success) {
    return next(
      AppError.badRequest(
        'Idempotency-Key header is required and must be 1-255 characters',
        raw === undefined ? 'MISSING_IDEMPOTENCY_KEY' : 'INVALID_IDEMPOTENCY_KEY',
      ),
    );
  }

  req.idempotencyKey = parsed.data;
  return next();
}

router.post(
  '/',
  authenticate,
  requireRole('customer'),
  requireIdempotencyKey,
  validateBody(createOrderSchema),
  async (req, res) => {
    const { statusCode, body } = await createOrder({
      user: req.user,
      idempotencyKey: req.idempotencyKey,
      payload: req.body,
    });
    res.status(statusCode).json(body);
  },
);

router.get(
  '/:id',
  authenticate,
  validateParams(orderIdParamSchema),
  async (req, res) => {
    const order = await getOrderById({
      user: req.user,
      orderId: req.params.id,
    });
    res.status(200).json(order);
  },
);

router.post(
  '/:id/status',
  authenticate,
  validateParams(orderIdParamSchema),
  validateBody(updateOrderStatusSchema),
  async (req, res) => {
    const order = await transitionOrderStatus({
      user: req.user,
      orderId: req.params.id,
      targetStatus: req.body.status,
      reason: req.body.reason,
    });
    res.status(200).json(order);
  },
);

export default router;
