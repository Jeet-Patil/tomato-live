import { z } from 'zod';

export const supportAskSchema = z.object({
  order_id: z.uuid('Invalid order ID').optional(),
  question: z
    .string({ message: 'question is required' })
    .trim()
    .min(1, 'question must be 1-500 characters')
    .max(500, 'question must be 1-500 characters'),
});
