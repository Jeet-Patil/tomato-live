import { Router } from 'express';
import { validateBody } from '../../shared/validate.js';
import { createActorsSchema } from './eval.schemas.js';
import { createEvalActors } from './eval.service.js';

const router = Router();

router.post('/actors', validateBody(createActorsSchema), async (req, res) => {
  const result = await createEvalActors(req.body);
  res.status(201).json(result);
});

export default router;
