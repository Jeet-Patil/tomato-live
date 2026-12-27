# Architecture

Tomato Live runs as a single Node.js process (`src/server.js`) hosting the Express 5 HTTP API and an in-process BullMQ dispatch worker.

## System Overview

```mermaid
flowchart LR
  Clients["Customers / Restaurants / Eval Harness"]
  Riders["Riders"]
  PayProvider["Payment Provider"]
  Gemini["Gemini API (optional)"]

  subgraph Proc["Single Node.js Process (src/server.js)"]
    OrderAPI["Express Order, Auth & Eval API"]
    Webhook["Payment Webhook (raw body HMAC)"]
    LocAPI["Rider Location Ingestion"]
    SSE["SSE Gateway (GET /api/orders/:id/track)"]
    Support["AI Support (tools + guard + templates)"]
    Worker["BullMQ Dispatch Worker (concurrency 5)"]
  end

  PG[("Postgres (Neon)")]
  Redis[("Redis (Render Key Value)")]

  Clients --> OrderAPI
  Clients --> SSE
  Clients --> Support
  PayProvider --> Webhook
  Riders --> LocAPI
  Riders --> OrderAPI

  OrderAPI --> PG
  OrderAPI -->|"post-commit enqueue"| Redis
  OrderAPI -->|"PUBLISH order:id:events"| Redis
  OrderAPI -.->|"rate limit Lua"| Redis

  Webhook --> PG
  Webhook -->|"PUBLISH order:id:events"| Redis

  LocAPI -->|"MULTI/EXEC: GEOADD + SET EX 60 + PUBLISH"| Redis

  Worker <-->|"dispatch queue"| Redis
  Worker <--> PG
  Worker -->|"Lua GEOSEARCH + stale prune"| Redis

  Redis -->|"shared subscriber (refcounted)"| SSE
  SSE -.->|"initial / status re-read"| PG

  Support --> PG
  Support -->|"batch location read"| Redis
  Support -.->|"tool-calling (6s timeout)"| Gemini
  Support -.->|"rate limit Lua"| Redis
```

### Runtime and Connections

- **API + Worker in one process:** `src/server.js` runs SQL migrations, binds the HTTP server (`0.0.0.0:$PORT`), and starts `startDispatchWorker()`. `SIGTERM`/`SIGINT` closes open SSE streams before `server.close()`, stops the worker, and closes Redis and Postgres clients with a 10s force-exit timer.
- **Postgres (`src/db/postgres.js`):** lazy `pg.Pool` (`idleTimeoutMillis: 15000`, `connectionTimeoutMillis: 10000`, default `max: 10`). No background polling.
- **Redis (`src/db/redis.js`, `queue.js`, `tracking.pubsub.js`, `worker.js`):**
  - Shared client (`lazyConnect: true`, `enableOfflineQueue: false`, `maxRetriesPerRequest: 1`, 2s timeout) for location store, order publishes, `/health`, and rate limiting.
  - Dedicated lazy queue-producer connection (2s timeout, `enableOfflineQueue: false`).
  - Dedicated BullMQ worker connection (`maxRetriesPerRequest: null`).
  - Dedicated shared subscriber connection for SSE with `autoResubscribe: false` and explicit resubscribe on reconnect.
- **Liveness:** `GET /ping` touches neither Postgres nor Redis. `GET /health` checks both on demand.

## Data Model

Schema comes from `src/db/migrations/001_initial_schema.sql` and `src/db/migrations/002_add_order_items.sql`. Currency uses `NUMERIC(12, 2)`. Enums use `TEXT` + `CHECK` constraints.

```mermaid
erDiagram
  users ||--o| riders : "user_id (UNIQUE)"
  users ||--o| restaurants : "user_id (UNIQUE)"
  users ||--o{ orders : "customer_id"
  users ||--o{ idempotency_keys : "user_id"
  users ||--o{ order_events : "actor_id (nullable)"
  restaurants ||--o{ orders : "restaurant_id"
  riders ||--o{ orders : "rider_id (nullable)"
  orders ||--o{ offers : "order_id"
  riders ||--o{ offers : "rider_id"
  orders ||--o{ payment_events : "order_id"
  orders ||--o{ order_events : "order_id"

  users {
    uuid id PK
    text email UK
    text password_hash
    text name
    text role
    timestamptz created_at
    timestamptz updated_at
  }

  riders {
    uuid id PK
    uuid user_id UK, FK
    int capacity
    int active_load
    timestamptz created_at
    timestamptz updated_at
  }

  restaurants {
    uuid id PK
    uuid user_id UK, FK
    text name
    double lat
    double lng
    timestamptz created_at
    timestamptz updated_at
  }

  orders {
    uuid id PK
    uuid customer_id FK
    uuid restaurant_id FK
    uuid rider_id FK
    text status
    numeric total
    text payment_status
    double delivery_lat
    double delivery_lng
    jsonb items
    timestamptz accepted_at
    timestamptz ready_at
    timestamptz picked_up_at
    timestamptz delivered_at
    timestamptz cancelled_at
    timestamptz created_at
    timestamptz updated_at
  }

  idempotency_keys {
    uuid id PK
    uuid user_id FK
    text key
    text request_hash
    int status_code
    jsonb response_body
    timestamptz created_at
  }

  offers {
    uuid id PK
    uuid order_id FK
    uuid rider_id FK
    text status
    timestamptz expires_at
    timestamptz responded_at
    timestamptz created_at
  }

  payment_events {
    uuid id PK
    text event_id UK
    uuid order_id FK
    text event_type
    numeric amount
    jsonb payload
    timestamptz processed_at
  }

  order_events {
    uuid id PK
    uuid order_id FK
    text from_status
    text to_status
    uuid actor_id FK
    text actor_role
    jsonb metadata
    timestamptz created_at
  }
```

### Key Constraints

- `users.role`: `CHECK` in `customer`, `restaurant`, `rider`, `admin`.
- `riders`: `capacity > 0`; `riders_active_load_bounds` (`0 <= active_load <= capacity`).
- `restaurants`: `lat BETWEEN -90 AND 90`, `lng BETWEEN -180 AND 180`.
- `orders`:
  - `status` in `PLACED`, `ACCEPTED`, `READY`, `PICKED_UP`, `DELIVERED`, `CANCELLED` (default `PLACED`).
  - `payment_status` in `PENDING`, `SUCCEEDED`, `FAILED`, `REFUNDED` (default `PENDING`).
  - `total >= 0`; `delivery_lat` / `delivery_lng` bounds.
  - `items` (`002_add_order_items.sql`): `JSONB NOT NULL DEFAULT '[]'::jsonb`, `CHECK (jsonb_typeof(items) = 'array')`.
  - `ON DELETE RESTRICT` on `customer_id`, `restaurant_id`, and `rider_id`.
- `idempotency_keys`: `UNIQUE (user_id, key)`; paired null check `(status_code IS NULL) = (response_body IS NULL)`.
- `offers`: `status` in `PENDING`, `ACCEPTED`, `REJECTED`, `EXPIRED`; `ON DELETE CASCADE` on `order_id` and `rider_id`.
- `payment_events`: `UNIQUE (event_id)`; `amount >= 0`; `ON DELETE RESTRICT` on `order_id`.
- `order_events`: `from_status` (nullable) and `to_status` checked against order statuses; `actor_role` includes `system`.

### Indexes

- `idx_riders_available`: partial index on `riders (id) WHERE active_load < capacity`.
- `orders`: `(customer_id, created_at DESC)`, `(restaurant_id, status, created_at DESC)`, partial `(rider_id, status) WHERE rider_id IS NOT NULL`, and `(status)`.
- `idempotency_keys`: `(created_at)`.
- `offers`:
  - `idx_offers_one_pending_per_order`: `UNIQUE (order_id) WHERE status = 'PENDING'`.
  - `idx_offers_one_accepted_per_order`: `UNIQUE (order_id) WHERE status = 'ACCEPTED'`.
  - `idx_offers_rider_pending`: `(rider_id, expires_at) WHERE status = 'PENDING'`.
  - `idx_offers_pending_expires_at`: `(expires_at) WHERE status = 'PENDING'`.
  - `idx_offers_order_id`: `(order_id)`.
- `payment_events`: `(order_id)`.
- `order_events`: `(order_id, created_at ASC)` and partial `(actor_id) WHERE actor_id IS NOT NULL`.

## Key Flows

### 1. Order Lifecycle

1. **Create (`POST /api/orders`):** `customer` sends items, delivery coords, and `Idempotency-Key`. Inside one transaction, the server inserts the key into `idempotency_keys` (`ON CONFLICT DO NOTHING`), hashes the canonical sorted-key body, computes `total` in integer paise, inserts the `PLACED` / `PENDING` order and initial `order_events` row, and stores the `201` response in `idempotency_keys`.
2. **Pay (`POST /api/payments/webhook`):** mounted before `express.json()` with `express.raw()`. Verifies constant-time `HMAC-SHA256(secret, "<t>.<raw body>")` within ±300s. Inside a transaction it locks the order (`FOR UPDATE`), inserts `payment_events` (`409 DUPLICATE_EVENT` on replay), compares amounts in integer paise (`400 AMOUNT_MISMATCH` rolls back), and updates `payment_status` to `SUCCEEDED` (or `REFUNDED` if already `CANCELLED`). Publishes `order:<id>:events` after `COMMIT`. Never changes `orders.status`.
3. **Transition (`POST /api/orders/:id/status`):** locks the order (`FOR UPDATE`), checks role/ownership and allowed transitions:
   - `PLACED -> ACCEPTED` (`restaurant`, `admin`): requires `payment_status = SUCCEEDED`.
   - `ACCEPTED -> READY` (`restaurant`, `admin`): publishes `order:<id>:events` and enqueues a BullMQ `dispatch-order` job after `COMMIT`.
   - `READY -> PICKED_UP` (`rider`, `admin`): requires `rider_id IS NOT NULL`.
   - `PICKED_UP -> DELIVERED` (`rider`, `admin`): decrements `riders.active_load`.
   - `CANCELLED` (`PLACED`: `customer`/`restaurant`/`admin`; `ACCEPTED`: `restaurant`/`admin`; `READY`: `admin`): expires `PENDING` offers, decrements `riders.active_load` if assigned, and sets `payment_status = REFUNDED` if `SUCCEEDED`.
4. `DELIVERED` and `CANCELLED` are terminal.

### 2. Dispatch and Offer Acceptance

```mermaid
sequenceDiagram
  participant Rest as Restaurant
  participant API as Order API
  participant PG as Postgres
  participant Q as Redis / BullMQ
  participant W as Dispatch Worker
  participant R as Rider

  Rest->>API: POST /api/orders/:id/status (READY)
  API->>PG: COMMIT status=READY
  API->>Q: add dispatch-order (unique jobId, post-commit)
  Q->>W: process dispatch-order
  W->>PG: BEGIN, SELECT order FOR UPDATE, expire overdue offers
  W->>Q: Lua findNearbyOnlineRiders (5 km, prune stale)
  W->>PG: lock candidate rider (SKIP LOCKED), count pending offers
  W->>PG: INSERT offers (PENDING, expires_at=NOW()+30s), COMMIT
  W->>Q: schedule offer-timeout (delay 30.1s)

  R->>API: GET /api/riders/:id/offers
  R->>API: POST /api/riders/:id/offers/:offerId/accept
  API->>PG: lock order -> offer -> rider
  API->>PG: check expires_at <= clock_timestamp(), capacity, status=READY
  API->>PG: UPDATE offer=ACCEPTED, order.rider_id, rider.active_load+1, COMMIT
  API->>Q: PUBLISH order:<id>:events
```

- **Ranking:** excludes riders in a 10s cooldown after an expired offer for that order, then sorts by fewest prior offers for that order, then nearest within 5 km.
- **Timeouts and retries:** `offer-timeout` runs after 30.1s. If early, `moveToDelayed` + `DelayedError` re-delays it. When overdue, it marks the offer `EXPIRED` and calls `dispatchOrder()` immediately. If no rider is eligible, retries use one deduplicated `retry-<orderId>` job every 5s (30s after 5 min), or 200–450ms when candidates were only locked. Dispatch stops completely once an order has been `READY` for more than 1 hour.
- **Recovery:** worker startup and any enqueue/timer failure trigger `recoverPendingDispatch()`, which repeats every 30s only while non-expired waiting orders or `PENDING` offers exist.
- **Accept:** keeps `orders.status` as `READY`, assigns `orders.rider_id`, and increments `riders.active_load`. Replays of an already-`ACCEPTED` offer by the same rider return `200` idempotently.

### 3. Location Ping to Customer (SSE)

```mermaid
sequenceDiagram
  participant R as Rider
  participant API as Rider Location API
  participant Redis as Redis
  participant Sub as Shared SSE Subscriber
  participant C as Customer SSE Client

  C->>API: GET /api/orders/:id/track
  API->>Sub: SUBSCRIBE order:<id>:events (before DB read)
  API->>PG: getOrderForTracking()
  API->>Sub: SUBSCRIBE rider:<riderId>:location (if assigned)
  API->>Redis: MULTI/EXEC GEOPOS + GET rider:seen:<id>
  API-->>C: event: snapshot (with rider_location & eta)

  R->>API: POST /api/riders/:id/location (every ~5s)
  API->>Redis: MULTI/EXEC GEOADD + SET rider:seen EX 60 + PUBLISH
  Redis-->>Sub: rider:<riderId>:location
  Sub-->>C: event: location + event: eta (0 Postgres queries)
```

- **Heartbeats and stale detection:** emits `: heartbeat` every 15s (no DB query). A 60s timer per stream marks `location.stale = true` and recalculates `eta` if no newer ping arrives; the next ping clears it.
- **Terminal end:** when the order becomes `DELIVERED` or `CANCELLED`, the stream detaches the rider subscription, emits `status`, `eta` (`null`), `end`, and closes.
- **Reconnect:** the shared subscriber uses `autoResubscribe: false`; on reconnect it resubscribes all active channels first, then triggers a DB order re-read and Redis location refresh (skipping any location older than the last live ping).

## Trade-offs and Limits

### How Double Assignment and Over-Capacity Are Prevented

- **Global lock order:** `dispatchOrder()`, `acceptOffer()`, and `transitionOrderStatus()` lock rows in the order `orders -> offers -> riders` to prevent deadlocks.
- **Two-step candidate check:** `dispatchOrder()` locks the order (`FOR UPDATE OF o`), expires overdue `PENDING` offers, locks a candidate rider (`FOR UPDATE SKIP LOCKED`), and then counts unexpired `PENDING` offers in a separate statement under `READ COMMITTED` so `active_load + pending < capacity` uses a fresh snapshot.
- **Database invariants:** `idx_offers_one_pending_per_order` prevents concurrent pending offers for one order; `idx_offers_one_accepted_per_order` prevents two accepted offers; `riders_active_load_bounds` enforces `0 <= active_load <= capacity`.
- **Single-release accounting:** `acceptOffer()` increments `active_load` once; only terminal `DELIVERED`/`CANCELLED` transitions under `FOR UPDATE` decrement it (`GREATEST(active_load - 1, 0)`).

### What Happens on a Late Accept

- `acceptOffer()` checks `offer.expires_at <= clock_timestamp()` **after** holding all three row locks (`orders`, `offers`, `riders`). A late accept fails with `409 OFFER_EXPIRED` even if the delayed BullMQ `offer-timeout` job has not run yet.
- When `offer-timeout` runs, `expireOfferIfOverdue()` marks the offer `EXPIRED` and immediately calls `dispatchOrder()` to move to the next eligible rider (with a 10s cooldown on the expired rider).
- If another rider already took the order or the order was cancelled, accept returns `409 ORDER_UNAVAILABLE`.

### How Location Writes Scale

- **What exists today:** `POST /api/riders/:id/location` does zero Postgres queries. Each ping executes one atomic Redis `MULTI/EXEC` round trip (`GEOADD riders:geo`, `SET rider:seen:<id> <ms> EX 60`, `PUBLISH rider:<id>:location`). Nearby lookups use an atomic Lua script (`GEOSEARCH` + `EXISTS` + batched `ZREM` of 500 stale members at a time) so stale pruning cannot remove a rider who just pinged.
- **What I would do later at larger scale:**
  - Shard `riders:geo` by city/geohash cell to avoid one hot sorted set on Redis's single thread.
  - Separate location ingestion from fan-out pub/sub and coalesce/downsample pings per order stream.
  - Buffer historical traces asynchronously before writing to Postgres/object storage (not stored today).
  - Run the BullMQ worker as a separate scaled process and size `pg.Pool` explicitly (with read replicas or caching where appropriate).

### Known Risks and Limits

- **Unimplemented bonus items:** route batching (2 orders per rider) and surge-aware dispatch are not built.
- **Verification gap:** `scripts/test-dispatch.js` was tested locally only; the other scripts and the 300-order/100-rider simulator (`run 0ef23719`) ran against Render.
- **Eval hook:** `POST /api/eval/actors` has no auth when `ENABLE_EVAL_HOOKS=true`; keep it `false` outside evaluation. All eval actors share exact `near.{lat,lng}` coordinates, and Redis GEO is written after Postgres `COMMIT` (a Redis failure leaves DB actors with no geo entry).
- **Optional webhook secret at boot:** `PAYMENT_WEBHOOK_SECRET` is optional in `src/config/env.js`; the server boots without it and returns `503 WEBHOOK_SECRET_NOT_CONFIGURED` until set.
- **Lazy `riders:geo` pruning:** expired riders stay in `riders:geo` until a nearby query covers their area or they ping again.
- **Default `pg.Pool` size:** `max` is unset (defaults to `10` connections shared by the API and worker concurrency `5`). In local runs against remote Neon Singapore, high RTT saturated the pool (`READY-to-offer` p50 `19.4s`, 74 unassigned at drain timeout); in-region on Render (`run 0ef23719`) it completed 300/300 with p50 `1082ms` / p95 `2050ms`.
- **Transactional migrations:** `src/db/migrate.js` wraps each `.sql` file in a transaction, so `CREATE INDEX CONCURRENTLY` cannot run inside it.
- **Money serialization & timestamps:** `pg` returns `NUMERIC(12, 2)` as strings, so services convert explicitly with `Number(...)`. There is no `updated_at` trigger; queries update it explicitly.
- **Rate limiting:** fixed 60s window allows ~2× burst across boundaries; fails open on Redis error or >500ms timeout; `CF-Connecting-IP` is trusted only behind a proxy that sets it (`trust proxy` is off, `X-Forwarded-For` is ignored).
- **Dedicated worker Redis connection & startup bcrypt:** the worker holds one persistent blocking Redis connection, and `auth.service.js` runs `bcrypt.hashSync` once at module load for timing equalization (`DUMMY_PASSWORD_HASH`).
- **Package metadata:** `package.json` still has `"main": "index.js"` and a placeholder `"test"` script that exits `1`.
