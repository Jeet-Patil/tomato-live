import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { env } from '../config/env.js';
import { closePostgres, pool } from './postgres.js';
import { hashPassword } from '../modules/auth/auth.service.js';

function requireSeedPasswords() {
  const missing = [];
  if (!env.SEED_ADMIN_PASSWORD) missing.push('SEED_ADMIN_PASSWORD');
  if (!env.SEED_DEMO_PASSWORD) missing.push('SEED_DEMO_PASSWORD');

  if (missing.length > 0) {
    throw new Error(
      `Missing required seed environment variable(s): ${missing.join(', ')}. ` +
        'Set them (minimum 8 characters each) before running npm run seed.',
    );
  }
}

async function upsertUser(client, { email, passwordHash, name, role }) {
  const inserted = await client.query(
    `INSERT INTO users (email, password_hash, name, role)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (email) DO NOTHING
     RETURNING id, email, role`,
    [email, passwordHash, name, role],
  );

  if (inserted.rows[0]) {
    return { user: inserted.rows[0], created: true };
  }

  const existing = await client.query(
    'SELECT id, email, role FROM users WHERE email = $1',
    [email],
  );
  return { user: existing.rows[0], created: false };
}

export async function seedDatabase() {
  requireSeedPasswords();

  const adminPasswordHash = await hashPassword(env.SEED_ADMIN_PASSWORD);
  const demoPasswordHash = await hashPassword(env.SEED_DEMO_PASSWORD);

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const admin = await upsertUser(client, {
      email: env.SEED_ADMIN_EMAIL,
      passwordHash: adminPasswordHash,
      name: 'Tomato Admin',
      role: 'admin',
    });

    const customer = await upsertUser(client, {
      email: 'customer@tomato.local',
      passwordHash: demoPasswordHash,
      name: 'Demo Customer',
      role: 'customer',
    });

    const restaurantUser = await upsertUser(client, {
      email: 'restaurant@tomato.local',
      passwordHash: demoPasswordHash,
      name: 'Demo Kitchen',
      role: 'restaurant',
    });

    await client.query(
      `INSERT INTO restaurants (user_id, name, lat, lng)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id) DO NOTHING`,
      [restaurantUser.user.id, 'Demo Kitchen', 28.6139, 77.209],
    );

    const riderUser = await upsertUser(client, {
      email: 'rider@tomato.local',
      passwordHash: demoPasswordHash,
      name: 'Demo Rider',
      role: 'rider',
    });

    await client.query(
      `INSERT INTO riders (user_id, capacity)
       VALUES ($1, $2)
       ON CONFLICT (user_id) DO NOTHING`,
      [riderUser.user.id, 2],
    );

    await client.query('COMMIT');

    const summary = [admin, customer, restaurantUser, riderUser];
    for (const { user, created } of summary) {
      console.log(`${created ? 'Seeded' : 'Skipped existing'} ${user.role}: ${user.email}`);
    }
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
  seedDatabase()
    .then(async () => {
      await closePostgres();
    })
    .catch(async (err) => {
      console.error('Seed failed:', err.message);
      await closePostgres().catch(() => {});
      process.exitCode = 1;
    });
}
