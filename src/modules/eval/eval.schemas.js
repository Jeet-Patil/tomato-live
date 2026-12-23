import { z } from 'zod';

// Redis GEO uses Web Mercator projection, which restricts latitude to roughly +/-85.05112878.
const REDIS_GEO_MAX_LAT = 85.05112878;

export const createActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(100).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z.object({
    lat: z.number().finite().min(-REDIS_GEO_MAX_LAT).max(REDIS_GEO_MAX_LAT),
    lng: z.number().finite().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(20).default(2),
});
