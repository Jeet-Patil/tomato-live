import { Router } from 'express';
import { AppError } from '../../shared/errors.js';
import { validateParams } from '../../shared/validate.js';
import { authenticate, requireRole } from '../auth/auth.middleware.js';
import { riderIdParamSchema } from './riders.schemas.js';
import { getPendingOffersForRider } from './riders.service.js';

const router = Router();

router.get(
  '/:id/offers',
  authenticate,
  requireRole('rider', 'admin'),
  validateParams(riderIdParamSchema),
  async (req, res) => {
    const riderId = req.params.id;

    if (req.user.role === 'rider' && req.user.rider_id !== riderId) {
      throw AppError.forbidden('Riders can only access their own offers', 'FORBIDDEN');
    }

    const offers = await getPendingOffersForRider(riderId);
    res.status(200).json({ offers });
  },
);

export default router;
