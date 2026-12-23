import pg from 'pg';
import { env } from '../config/env.js';

const { Pool } = pg;

export const pool = new Pool({
  connectionString: env.DATABASE_URL,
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
