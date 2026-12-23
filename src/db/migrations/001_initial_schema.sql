-- 001_initial_schema.sql
-- Core schema for Tomato Live (M1-M7 + eval hooks).
-- Runs inside a transaction managed by src/db/migrate.js (no CONCURRENTLY DDL).
-- Uses TEXT + CHECK constraints instead of Postgres ENUMs for simpler future migrations.
-- Uses gen_random_uuid() (built into Postgres 13+).

CREATE TABLE users (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email         TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  name          TEXT,
  role          TEXT NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE riders (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  capacity    INTEGER NOT NULL DEFAULT 2 CHECK (capacity > 0),
  active_load INTEGER NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT riders_active_load_bounds CHECK (active_load >= 0 AND active_load <= capacity)
);

-- Supports quick lookup of riders with remaining carrying capacity.
CREATE INDEX idx_riders_available
  ON riders (id)
  WHERE active_load < capacity;

CREATE TABLE restaurants (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  lat        DOUBLE PRECISION NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng        DOUBLE PRECISION NOT NULL CHECK (lng BETWEEN -180 AND 180),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE orders (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id    UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  restaurant_id  UUID NOT NULL REFERENCES restaurants(id) ON DELETE RESTRICT,
  rider_id       UUID REFERENCES riders(id) ON DELETE RESTRICT,
  status         TEXT NOT NULL DEFAULT 'PLACED'
                   CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  total          NUMERIC(12, 2) NOT NULL CHECK (total >= 0),
  payment_status TEXT NOT NULL DEFAULT 'PENDING'
                   CHECK (payment_status IN ('PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED')),
  delivery_lat   DOUBLE PRECISION NOT NULL CHECK (delivery_lat BETWEEN -90 AND 90),
  delivery_lng   DOUBLE PRECISION NOT NULL CHECK (delivery_lng BETWEEN -180 AND 180),
  accepted_at    TIMESTAMPTZ,
  ready_at       TIMESTAMPTZ,
  picked_up_at   TIMESTAMPTZ,
  delivered_at   TIMESTAMPTZ,
  cancelled_at   TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_orders_customer_created
  ON orders (customer_id, created_at DESC);

CREATE INDEX idx_orders_restaurant_status_created
  ON orders (restaurant_id, status, created_at DESC);

CREATE INDEX idx_orders_rider_status
  ON orders (rider_id, status)
  WHERE rider_id IS NOT NULL;

CREATE INDEX idx_orders_status
  ON orders (status);

CREATE TABLE idempotency_keys (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key           TEXT NOT NULL,
  request_hash  TEXT NOT NULL,
  status_code   INTEGER,
  response_body JSONB,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT idempotency_keys_user_key_unique UNIQUE (user_id, key),
  CONSTRAINT idempotency_keys_response_pair CHECK ((status_code IS NULL) = (response_body IS NULL))
);

CREATE INDEX idx_idempotency_keys_created_at
  ON idempotency_keys (created_at);

CREATE TABLE offers (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id     UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id     UUID NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
  status       TEXT NOT NULL DEFAULT 'PENDING'
                 CHECK (status IN ('PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED')),
  expires_at   TIMESTAMPTZ NOT NULL,
  responded_at TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Guarantees at most one active pending offer per order at a time.
CREATE UNIQUE INDEX idx_offers_one_pending_per_order
  ON offers (order_id)
  WHERE status = 'PENDING';

-- Defense-in-depth: guarantees at most one accepted offer per order under parallel dispatch.
CREATE UNIQUE INDEX idx_offers_one_accepted_per_order
  ON offers (order_id)
  WHERE status = 'ACCEPTED';

-- Powers GET /api/riders/:id/offers for active pending offers.
CREATE INDEX idx_offers_rider_pending
  ON offers (rider_id, expires_at)
  WHERE status = 'PENDING';

-- Supports offer expiration checks and full offer history per order.
CREATE INDEX idx_offers_pending_expires_at
  ON offers (expires_at)
  WHERE status = 'PENDING';

CREATE INDEX idx_offers_order_id
  ON offers (order_id);

CREATE TABLE payment_events (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id     TEXT NOT NULL UNIQUE,
  order_id     UUID NOT NULL REFERENCES orders(id) ON DELETE RESTRICT,
  event_type   TEXT NOT NULL,
  amount       NUMERIC(12, 2) NOT NULL CHECK (amount >= 0),
  payload      JSONB NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_payment_events_order_id
  ON payment_events (order_id);

CREATE TABLE order_events (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id    UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  from_status TEXT CHECK (
                from_status IS NULL OR
                from_status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')
              ),
  to_status   TEXT NOT NULL
                CHECK (to_status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  actor_id    UUID REFERENCES users(id) ON DELETE SET NULL,
  actor_role  TEXT CHECK (
                actor_role IS NULL OR
                actor_role IN ('customer', 'restaurant', 'rider', 'admin', 'system')
              ),
  metadata    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_order_events_order_created
  ON order_events (order_id, created_at ASC);

CREATE INDEX idx_order_events_actor_id
  ON order_events (actor_id)
  WHERE actor_id IS NOT NULL;
