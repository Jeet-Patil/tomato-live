import { pool } from '../../db/postgres.js';

export async function getPendingOffersForRider(riderId) {
  const { rows } = await pool.query(
    `SELECT id AS offer_id, order_id
     FROM offers
     WHERE rider_id = $1
       AND status = 'PENDING'
       AND expires_at > NOW()
     ORDER BY created_at ASC`,
    [riderId],
  );

  return rows;
}
