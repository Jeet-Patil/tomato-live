import { Router } from 'express';
import { env } from '../../config/env.js';
import { createRateLimiter, getClientIp } from '../../shared/rateLimit.js';
import { validateBody } from '../../shared/validate.js';
import { loginSchema, registerSchema } from './auth.schemas.js';
import { loginUser, registerUser } from './auth.service.js';

const router = Router();

const registerRateLimiter = createRateLimiter({
  route: 'register',
  limit: env.RATE_LIMIT_REGISTER_PER_MIN,
  keyGenerator: getClientIp,
});

const loginRateLimiter = createRateLimiter({
  route: 'login',
  limit: env.RATE_LIMIT_LOGIN_PER_MIN,
  keyGenerator: getClientIp,
});

router.post('/register', registerRateLimiter, validateBody(registerSchema), async (req, res) => {
  const result = await registerUser(req.body);
  res.status(201).json(result);
});

router.post('/login', loginRateLimiter, validateBody(loginSchema), async (req, res) => {
  const result = await loginUser(req.body);
  res.status(200).json(result);
});

export default router;
