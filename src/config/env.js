import 'dotenv/config';
import { z } from 'zod';

const booleanString = (defaultValue = 'false') =>
  z
    .enum(['true', 'false', '1', '0'])
    .default(defaultValue)
    .transform((value) => value === 'true' || value === '1');

const positiveInt = (defaultValue) => z.coerce.number().int().positive().default(defaultValue);

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  REDIS_URL: z.string().min(1, 'REDIS_URL is required'),
  JWT_SECRET: z.string().min(16, 'JWT_SECRET must be at least 16 characters'),
  JWT_EXPIRES_IN: z.string().min(1).default('24h'),
  PAYMENT_WEBHOOK_SECRET: z.string().min(1).optional(),
  ENABLE_EVAL_HOOKS: booleanString('false'),
  RATE_LIMIT_ENABLED: booleanString('true'),
  RATE_LIMIT_LOGIN_PER_MIN: positiveInt(100),
  RATE_LIMIT_REGISTER_PER_MIN: positiveInt(60),
  RATE_LIMIT_SUPPORT_PER_MIN: positiveInt(60),
  GEMINI_API_KEY: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().min(1).optional(),
  ),
  GEMINI_MODEL: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().trim().min(1).default('gemini-3.5-flash-lite'),
  ),
  SEED_ADMIN_EMAIL: z.string().trim().toLowerCase().pipe(z.email()).default('admin@tomato.local'),
  SEED_ADMIN_PASSWORD: z.string().min(8).optional(),
  SEED_DEMO_PASSWORD: z.string().min(8).optional(),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  const issues = parsed.error.issues
    .map((issue) => `  - ${issue.path.join('.') || 'env'}: ${issue.message}`)
    .join('\n');
  throw new Error(`Invalid environment configuration:\n${issues}`);
}

export const env = Object.freeze(parsed.data);
