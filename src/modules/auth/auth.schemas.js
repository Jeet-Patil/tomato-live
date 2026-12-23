import { z } from 'zod';

// Admins can never be created through public registration; use src/db/seed.js instead.
export const PUBLIC_ROLES = ['customer', 'restaurant', 'rider'];

const emailSchema = z.string().trim().toLowerCase().pipe(z.email());

export const registerSchema = z
  .object({
    email: emailSchema,
    password: z.string().min(8, 'Password must be at least 8 characters').max(128),
    name: z.string().trim().min(1).max(120).optional(),
    role: z.enum(PUBLIC_ROLES, {
      message: 'Role must be one of: customer, restaurant, rider',
    }).default('customer'),
    lat: z.number().finite().min(-90).max(90).optional(),
    lng: z.number().finite().min(-180).max(180).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.role !== 'restaurant') return;

    if (!data.name) {
      ctx.addIssue({
        code: 'custom',
        path: ['name'],
        message: 'Restaurant name is required when role is restaurant',
      });
    }
    if (data.lat === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['lat'],
        message: 'lat is required when role is restaurant',
      });
    }
    if (data.lng === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['lng'],
        message: 'lng is required when role is restaurant',
      });
    }
  });

export const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, 'Password is required'),
});
