import { Router } from 'express';
import { validateBody } from '../../shared/validate.js';
import { loginSchema, registerSchema } from './auth.schemas.js';
import { loginUser, registerUser } from './auth.service.js';

const router = Router();

router.post('/register', validateBody(registerSchema), async (req, res) => {
  const result = await registerUser(req.body);
  res.status(201).json(result);
});

router.post('/login', validateBody(loginSchema), async (req, res) => {
  const result = await loginUser(req.body);
  res.status(200).json(result);
});

export default router;
