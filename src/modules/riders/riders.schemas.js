import { z } from 'zod';

export const riderIdParamSchema = z.object({
  id: z.uuid('Invalid rider ID'),
});
