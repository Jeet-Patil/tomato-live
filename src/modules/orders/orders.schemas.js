import { z } from 'zod';

// Maximum value representable in Postgres NUMERIC(12, 2).
export const MAX_ORDER_TOTAL_PAISE = 999_999_999_999n;
const MAX_ITEM_PRICE = 9_999_999_999.99;

export function hasAtMostTwoDecimals(value) {
  if (!Number.isFinite(value) || value < 0) return false;
  const str = value.toString();
  if (str.includes('e') || str.includes('E')) {
    const [, expStr] = str.split(/[eE]/);
    return Number(expStr) >= 0;
  }
  const dotIndex = str.indexOf('.');
  return dotIndex === -1 || str.length - dotIndex - 1 <= 2;
}

const orderItemSchema = z.object({
  name: z.string().trim().min(1, 'Item name is required').max(200),
  quantity: z.number().int('Quantity must be an integer').min(1).max(50),
  price: z
    .number()
    .finite('Price must be a finite number')
    .min(0, 'Price must be non-negative')
    .max(MAX_ITEM_PRICE, 'Price exceeds maximum allowed value')
    .refine(hasAtMostTwoDecimals, 'Price must have at most 2 decimal places'),
});

export const createOrderSchema = z.object({
  restaurant_id: z.uuid('Invalid restaurant ID'),
  items: z
    .array(orderItemSchema)
    .min(1, 'Order must contain at least 1 item')
    .max(50, 'Order cannot contain more than 50 items'),
  delivery_location: z.object({
    lat: z.number().finite().min(-90).max(90),
    lng: z.number().finite().min(-180).max(180),
  }),
});

export const orderIdParamSchema = z.object({
  id: z.uuid('Invalid order ID'),
});

export const idempotencyKeySchema = z
  .string({ message: 'Idempotency-Key header is required' })
  .trim()
  .min(1, 'Idempotency-Key header must be 1-255 characters')
  .max(255, 'Idempotency-Key header must be 1-255 characters');

export const TARGET_ORDER_STATUSES = [
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
];

export const updateOrderStatusSchema = z.object({
  status: z.enum(TARGET_ORDER_STATUSES, {
    message: 'status must be one of: ACCEPTED, READY, PICKED_UP, DELIVERED, CANCELLED',
  }),
  reason: z.string().trim().min(1, 'reason cannot be empty').max(500).optional(),
});
