import { z } from 'zod';
import { REDIS_GEO_MAX_LAT } from './riderLocation.store.js';

export const riderIdParamSchema = z.object({
  id: z.uuid('Invalid rider ID'),
});

export const riderOfferParamsSchema = z.object({
  id: z.uuid('Invalid rider ID'),
  offerId: z.uuid('Invalid offer ID'),
});

export const updateRiderLocationSchema = z.object({
  lat: z
    .number()
    .finite('lat must be a finite number')
    .min(-REDIS_GEO_MAX_LAT, `lat must be >= -${REDIS_GEO_MAX_LAT}`)
    .max(REDIS_GEO_MAX_LAT, `lat must be <= ${REDIS_GEO_MAX_LAT}`),
  lng: z
    .number()
    .finite('lng must be a finite number')
    .min(-180, 'lng must be >= -180')
    .max(180, 'lng must be <= 180'),
});
