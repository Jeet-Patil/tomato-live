import { Router } from 'express';
import { AppError } from '../../shared/errors.js';
import { validateBody, validateParams } from '../../shared/validate.js';
import { authenticate, requireRole } from '../auth/auth.middleware.js';
import { RIDER_LOCATION_TTL_SECONDS, setRiderLocations } from './riderLocation.store.js';
import {
  riderIdParamSchema,
  riderOfferParamsSchema,
  updateRiderLocationSchema,
} from './riders.schemas.js';
import { acceptOffer, getPendingOffersForRider } from './riders.service.js';

const router = Router();

router.post(
  '/:id/location',
  authenticate,
  requireRole('rider'),
  validateParams(riderIdParamSchema),
  validateBody(updateRiderLocationSchema),
  async (req, res) => {
    const riderId = req.params.id;

    if (req.user.rider_id !== riderId) {
      throw AppError.forbidden('Riders can only update their own location', 'FORBIDDEN');
    }

    const { lat, lng } = req.body;
    try {
      await setRiderLocations([{ riderId, lat, lng }]);
    } catch (err) {
      console.error('Failed to update rider location in Redis:', err.message);
      throw AppError.serviceUnavailable(
        'Location store is temporarily unavailable',
        'LOCATION_STORE_UNAVAILABLE',
      );
    }

    res.status(200).json({
      rider_id: riderId,
      lat,
      lng,
      ttl_seconds: RIDER_LOCATION_TTL_SECONDS,
    });
  },
);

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

router.post(
  '/:id/offers/:offerId/accept',
  authenticate,
  requireRole('rider'),
  validateParams(riderOfferParamsSchema),
  async (req, res) => {
    const { id: riderId, offerId } = req.params;

    if (req.user.rider_id !== riderId) {
      throw AppError.forbidden('Riders can only accept their own offers', 'FORBIDDEN');
    }

    const result = await acceptOffer({ riderId, offerId });
    res.status(200).json(result);
  },
);

export default router;
