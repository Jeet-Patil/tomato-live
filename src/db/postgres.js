import pg from 'pg';
import { env } from '../config/env.js';

const { Pool } = pg;

// pg.Pool is lazy and does not connect or poll while idle, allowing Neon to scale to zero.
export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  idleTimeoutMillis: 15_000,
  connectionTimeoutMillis: 10_000,
});

pool.on('error', (err) => {
  console.error('Unexpected Postgres pool error:', err.message);
});

export async function checkPostgres() {
  const start = performance.now();
  await pool.query('SELECT 1');
  return {
    status: 'up',
    latencyMs: Math.round(performance.now() - start),
  };
}

export async function closePostgres() {
  await pool.end();
}
