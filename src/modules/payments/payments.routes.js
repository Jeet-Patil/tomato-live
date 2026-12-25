import express, { Router } from 'express';
import { AppError } from '../../shared/errors.js';
import { paymentWebhookSchema } from './payments.schemas.js';
import {
  processPaymentSucceededWebhook,
  verifyWebhookSignature,
} from './payments.service.js';

const router = Router();

// Capture exact raw request bytes for HMAC verification before JSON parsing.
router.post('/webhook', express.raw({ type: '*/*' }), async (req, res) => {
  const rawBody = req.body;
  const signatureHeader = req.headers['x-signature'];

  verifyWebhookSignature({ rawBody, signatureHeader });

  let parsedBody;
  try {
    parsedBody = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw AppError.badRequest('Malformed JSON request body', 'INVALID_JSON');
  }

  const validated = paymentWebhookSchema.safeParse(parsedBody);
  if (!validated.success) {
    throw validated.error;
  }

  const result = await processPaymentSucceededWebhook({
    event: validated.data,
    rawPayload: parsedBody,
  });

  res.status(200).json(result);
});

export default router;
