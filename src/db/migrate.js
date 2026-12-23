import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { closePostgres, pool } from './postgres.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(__dirname, 'migrations');

// Arbitrary fixed 64-bit integer key for pg_advisory_xact_lock.
// Using a transaction-scoped lock keeps it safe on both direct and PgBouncer/Neon pooled URLs.
const MIGRATION_LOCK_KEY = 482019471;

export async function runMigrations() {
  let entries;
  try {
    entries = await readdir(MIGRATIONS_DIR);
  } catch (err) {
    if (err.code === 'ENOENT') {
      console.log('No migrations directory found; skipping migrations.');
      return [];
    }
    throw err;
  }

  const files = entries.filter((name) => name.endsWith('.sql')).sort();

  // Skip connecting entirely when there are no SQL files yet (avoids waking Neon unnecessarily).
  if (files.length === 0) {
    console.log('No migrations to run.');
    return [];
  }

  const client = await pool.connect();
  const applied = [];

  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query('COMMIT');

    for (const filename of files) {
      const sql = await readFile(path.join(MIGRATIONS_DIR, filename), 'utf8');

      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);

      const { rowCount } = await client.query(
        'SELECT 1 FROM schema_migrations WHERE filename = $1',
        [filename],
      );

      if (rowCount > 0) {
        await client.query('COMMIT');
        continue;
      }

      // Each migration runs in its own transaction, so avoid non-transactional DDL
      // like CREATE INDEX CONCURRENTLY unless handled outside this runner.
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [filename]);
      await client.query('COMMIT');

      applied.push(filename);
      console.log(`Applied migration: ${filename}`);
    }

    if (applied.length === 0) {
      console.log('Database schema is up to date.');
    }

    return applied;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectRun) {
  runMigrations()
    .then(async () => {
      await closePostgres();
    })
    .catch(async (err) => {
      console.error('Migration failed:', err);
      await closePostgres().catch(() => {});
      process.exitCode = 1;
    });
}
