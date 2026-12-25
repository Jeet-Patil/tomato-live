import { Router } from 'express';
import { AppError } from '../../shared/errors.js';
import { validateParams } from '../../shared/validate.js';
import { authenticate, authenticateToken } from '../auth/auth.middleware.js';
import { orderIdParamSchema } from '../orders/orders.schemas.js';
import { streamOrderTracking } from './tracking.service.js';

const router = Router();

// Route-local auth: supports Authorization: Bearer <token>, or ?access_token=<token> on this route only.
// Never logs the token.
function authenticateTracking(req, res, next) {
  if (req.headers.authorization !== undefined) {
    return authenticate(req, res, next);
  }

  const rawQueryToken = req.query.access_token;
  if (rawQueryToken === undefined) {
    return next(AppError.unauthorized('Missing authentication token', 'UNAUTHORIZED'));
  }
  if (Array.isArray(rawQueryToken) || typeof rawQueryToken !== 'string') {
    return next(AppError.unauthorized('Invalid authentication token', 'INVALID_TOKEN'));
  }

  const token = rawQueryToken.trim();
  if (!token) {
    return next(AppError.unauthorized('Missing authentication token', 'UNAUTHORIZED'));
  }

  return authenticateToken(req, token, next);
}

router.get(
  '/:id/track',
  authenticateTracking,
  validateParams(orderIdParamSchema),
  async (req, res) => {
    await streamOrderTracking({
      req,
      res,
      user: req.user,
      orderId: req.params.id,
    });
  },
);

export default router;
