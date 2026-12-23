import { randomBytes, randomUUID } from 'node:crypto';
import { pool } from '../../db/postgres.js';
import { hashPassword, signAccessToken } from '../auth/auth.service.js';
import { setRiderLocations } from '../riders/riderLocation.store.js';

export async function createEvalActors({
  riders: riderCount,
  restaurants: restaurantCount,
  customers: customerCount,
  near,
  rider_capacity: riderCapacity,
}) {
  // Hash one random password per batch so large actor creation stays fast on low-CPU instances.
  const passwordHash = await hashPassword(randomBytes(24).toString('hex'));

  const ridersToCreate = Array.from({ length: riderCount }, (_, i) => {
    const userId = randomUUID();
    const riderId = randomUUID();
    return {
      userId,
      riderId,
      email: `eval-rider-${riderId}@eval.local`,
      name: `Eval Rider ${i + 1}`,
      capacity: riderCapacity,
    };
  });

  const restaurantsToCreate = Array.from({ length: restaurantCount }, (_, i) => {
    const userId = randomUUID();
    const restaurantId = randomUUID();
    return {
      userId,
      restaurantId,
      email: `eval-restaurant-${restaurantId}@eval.local`,
      name: `Eval Restaurant ${i + 1}`,
      lat: near.lat,
      lng: near.lng,
    };
  });

  const customersToCreate = Array.from({ length: customerCount }, (_, i) => {
    const userId = randomUUID();
    return {
      userId,
      email: `eval-customer-${userId}@eval.local`,
      name: `Eval Customer ${i + 1}`,
    };
  });

  const totalUsers = riderCount + restaurantCount + customerCount;
  if (totalUsers > 0) {
    const userIds = [];
    const emails = [];
    const names = [];
    const roles = [];

    for (const r of ridersToCreate) {
      userIds.push(r.userId);
      emails.push(r.email);
      names.push(r.name);
      roles.push('rider');
    }
    for (const rest of restaurantsToCreate) {
      userIds.push(rest.userId);
      emails.push(rest.email);
      names.push(rest.name);
      roles.push('restaurant');
    }
    for (const c of customersToCreate) {
      userIds.push(c.userId);
      emails.push(c.email);
      names.push(c.name);
      roles.push('customer');
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      await client.query(
        `INSERT INTO users (id, email, password_hash, name, role)
         SELECT id, email, $5::text, name, role
         FROM unnest($1::uuid[], $2::text[], $3::text[], $4::text[])
           AS t(id, email, name, role)`,
        [userIds, emails, names, roles, passwordHash],
      );

      if (ridersToCreate.length > 0) {
        await client.query(
          `INSERT INTO riders (id, user_id, capacity)
           SELECT id, user_id, $3::integer
           FROM unnest($1::uuid[], $2::uuid[]) AS t(id, user_id)`,
          [
            ridersToCreate.map((r) => r.riderId),
            ridersToCreate.map((r) => r.userId),
            riderCapacity,
          ],
        );
      }

      if (restaurantsToCreate.length > 0) {
        await client.query(
          `INSERT INTO restaurants (id, user_id, name, lat, lng)
           SELECT id, user_id, name, $4::double precision, $5::double precision
           FROM unnest($1::uuid[], $2::uuid[], $3::text[]) AS t(id, user_id, name)`,
          [
            restaurantsToCreate.map((r) => r.restaurantId),
            restaurantsToCreate.map((r) => r.userId),
            restaurantsToCreate.map((r) => r.name),
            near.lat,
            near.lng,
          ],
        );
      }

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  // Only populate Redis GEO after the Postgres transaction commits so rolled-back riders never leak.
  if (ridersToCreate.length > 0) {
    await setRiderLocations(
      ridersToCreate.map((r) => ({
        riderId: r.riderId,
        lat: near.lat,
        lng: near.lng,
      })),
    );
  }

  return {
    riders: ridersToCreate.map((r) => ({
      id: r.riderId,
      token: signAccessToken({
        id: r.userId,
        email: r.email,
        role: 'rider',
        rider_id: r.riderId,
      }),
      capacity: r.capacity,
    })),
    restaurants: restaurantsToCreate.map((r) => ({
      id: r.restaurantId,
      token: signAccessToken({
        id: r.userId,
        email: r.email,
        role: 'restaurant',
        restaurant_id: r.restaurantId,
      }),
    })),
    customers: customersToCreate.map((c) => ({
      id: c.userId,
      token: signAccessToken({
        id: c.userId,
        email: c.email,
        role: 'customer',
      }),
    })),
  };
}
