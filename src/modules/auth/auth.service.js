import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import { pool } from '../../db/postgres.js';
import { AppError } from '../../shared/errors.js';

const SALT_ROUNDS = 10;
const JWT_ALGORITHM = 'HS256';
// Valid bcrypt hash used to equalize login timing when an email is not found.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync('__tomato_dummy_password__', SALT_ROUNDS);

export function hashPassword(password) {
  return bcrypt.hash(password, SALT_ROUNDS);
}

export function verifyPassword(password, hash) {
  return bcrypt.compare(password, hash);
}

export function signAccessToken(user) {
  const payload = {
    sub: user.id,
    role: user.role,
    email: user.email,
  };

  if (user.rider_id) {
    payload.rider_id = user.rider_id;
  }
  if (user.restaurant_id) {
    payload.restaurant_id = user.restaurant_id;
  }

  return jwt.sign(payload, env.JWT_SECRET, {
    algorithm: JWT_ALGORITHM,
    expiresIn: env.JWT_EXPIRES_IN,
  });
}

export function verifyAccessToken(token) {
  return jwt.verify(token, env.JWT_SECRET, {
    algorithms: [JWT_ALGORITHM],
  });
}

function formatUserResponse(row) {
  const user = {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
  };

  if (row.rider_id) {
    user.rider_id = row.rider_id;
  }
  if (row.restaurant_id) {
    user.restaurant_id = row.restaurant_id;
  }

  return user;
}

export async function registerUser({ email, password, name = null, role, lat, lng }) {
  const passwordHash = await hashPassword(password);
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const { rows } = await client.query(
      `INSERT INTO users (email, password_hash, name, role)
       VALUES ($1, $2, $3, $4)
       RETURNING id, email, name, role`,
      [email, passwordHash, name, role],
    );

    const userRow = rows[0];

    if (role === 'rider') {
      const riderRes = await client.query(
        `INSERT INTO riders (user_id)
         VALUES ($1)
         RETURNING id`,
        [userRow.id],
      );
      userRow.rider_id = riderRes.rows[0].id;
    } else if (role === 'restaurant') {
      const restRes = await client.query(
        `INSERT INTO restaurants (user_id, name, lat, lng)
         VALUES ($1, $2, $3, $4)
         RETURNING id`,
        [userRow.id, name, lat, lng],
      );
      userRow.restaurant_id = restRes.rows[0].id;
    }

    await client.query('COMMIT');

    const user = formatUserResponse(userRow);
    const token = signAccessToken(user);
    return { token, user };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') {
      throw AppError.conflict('An account with this email already exists', 'EMAIL_TAKEN');
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function loginUser({ email, password }) {
  const { rows } = await pool.query(
    `SELECT
       u.id,
       u.email,
       u.name,
       u.role,
       u.password_hash,
       ri.id AS rider_id,
       re.id AS restaurant_id
     FROM users u
     LEFT JOIN riders ri ON ri.user_id = u.id
     LEFT JOIN restaurants re ON re.user_id = u.id
     WHERE u.email = $1`,
    [email],
  );

  const row = rows[0];

  if (!row) {
    await verifyPassword(password, DUMMY_PASSWORD_HASH);
    throw AppError.unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
  }

  const valid = await verifyPassword(password, row.password_hash);
  if (!valid) {
    throw AppError.unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
  }

  const user = formatUserResponse(row);
  const token = signAccessToken(user);
  return { token, user };
}
