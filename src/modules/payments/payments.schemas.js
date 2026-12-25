import { z } from 'zod';
import { hasAtMostTwoDecimals } from '../orders/orders.schemas.js';

// Maximum value representable in Postgres NUMERIC(12, 2).
const MAX_PAYMENT_AMOUNT = 9_999_999_999.99;

export const paymentWebhookSchema = z.object({
  id: z.string().trim().min(1, 'Event id is required').max(255),
  type: z.literal('payment.succeeded', {
    message: 'Unsupported webhook event type; expected payment.succeeded',
  }),
  data: z.object({
    order_id: z.uuid('Invalid order_id'),
    amount: z
      .number()
      .finite('amount must be a finite number')
      .min(0, 'amount must be non-negative')
      .max(MAX_PAYMENT_AMOUNT, 'amount exceeds maximum allowed value')
      .refine(hasAtMostTwoDecimals, 'amount must have at most 2 decimal places'),
  }),
});
