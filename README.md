# Tomato Live

Backend API for food-order dispatch, live rider tracking, signed payment webhooks, and grounded AI order support.

- **Live base URL:** https://tomato-live-lb71.onrender.com
- **Interactive API docs (OpenAPI 3.0.3 / Swagger UI):** https://tomato-live-lb71.onrender.com/docs (raw spec at `/openapi.json`)
- **Health check (Postgres + Redis):** https://tomato-live-lb71.onrender.com/health
- **Liveness ping (no DB or Redis):** https://tomato-live-lb71.onrender.com/ping

Note: the deployment runs on a Render free web service and may take about a minute to wake after sitting idle.

## Architecture

Tomato Live runs as **one deployable Node.js process** with the BullMQ dispatch worker running in-process alongside the Express API (`src/server.js`).

```mermaid
flowchart LR
  Client["Client / Eval Harness"] --> API["Express Order API"]
  Provider["Payment Provider"] --> Webhook["POST /api/payments/webhook"]
  Rider["Rider Client"] --> LocAPI["POST /api/riders/:id/location"]

  API --> PG[("Postgres (Neon)")]
  Webhook --> PG
  API -->|"post-commit enqueue"| Queue["BullMQ queue: dispatch"]
  Queue --> Redis[("Redis (Render Key Value)")]
  Worker["In-process Dispatch Worker"] <--> Redis
  Worker <--> PG

  LocAPI -->|"MULTI/EXEC GEO + TTL + PUBLISH"| Redis
  API -->|"PUBLISH order:&lt;id&gt;:events"| Redis
  Webhook -->|"PUBLISH order:&lt;id&gt;:events"| Redis
  Redis --> SSE["SSE Gateway (GET /api/orders/:id/track)"]
  SSE --> Customer["Tracking Subscriber"]
```

### Tech Stack

- **Runtime:** Node.js (ESM, plain JavaScript), Express 5
- **Validation:** Zod v4
- **Auth:** `bcryptjs`, `jsonwebtoken` (HS256)
- **Database:** PostgreSQL (Neon) via `pg` (raw SQL, no ORM; transactional migrations in `src/db/migrations/`)
- **Cache / Geo / Queue / PubSub:** Redis (Render Key Value) via `ioredis` and BullMQ v6
- **AI support:** `@google/genai` (manual tool-calling loop with output guard and template fallback)
- **API docs:** `swagger-ui-express` serving `src/modules/docs/openapi.js`

### Folder Layout

```text
src/
  app.js                 Express app factory and route mounting
  server.js              Migrations, HTTP server, in-process BullMQ worker, graceful shutdown
  config/env.js          dotenv loading and Zod environment validation
  db/                    pg Pool, ioredis clients/helpers, migrate.js, seed.js, migrations/
  routes/health.js       GET /health readiness check (Postgres + Redis)
  shared/                AppError, error envelope formatter, errorHandler, Zod middleware, Redis rate limiter
  modules/
    auth/                Registration, login, bcrypt/JWT helpers, authenticate/requireRole
    docs/                OpenAPI 3.0.3 spec (/openapi.json) and Swagger UI (/docs)
    eval/                POST /api/eval/actors (mounted only when ENABLE_EVAL_HOOKS=true)
    orders/              Order creation (idempotent), retrieval, status state machine
    payments/            Raw-body HMAC webhook verification and idempotent processing
    riders/              Redis GEO location store, offer listing, transactional accept
    dispatch/            BullMQ queue producer, dispatch/expiry/recovery logic, worker
    tracking/            ETA calculator, shared Redis pub/sub subscriber, SSE stream route
    support/             Delay classifier, grounded templates, tools, guard, Gemini agent
scripts/
  simulate.js            Load and concurrency simulator (G2)
  test-*.js              Unit, API, race, SSE, support, and OpenAPI verification scripts
```

## Local Setup

### Prerequisites

- Node.js (with ESM support and `node --watch` for `npm run dev`)
- PostgreSQL 13+ (uses `gen_random_uuid()`)
- Redis 6.2+ (uses `GEOSEARCH`)

### Install

```bash
npm install
cp .env.example .env
```

### Environment Variables

All variables are validated at startup in `src/config/env.js`. Do not commit `.env`.

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `NODE_ENV` | Optional | `development` | One of `development`, `test`, `production` |
| `HOST` | Optional | `0.0.0.0` | HTTP bind host |
| `PORT` | Optional | `3000` | HTTP bind port (`1`–`65535`) |
| `DATABASE_URL` | Required | — | PostgreSQL connection string |
| `REDIS_URL` | Required | — | Redis connection string |
| `JWT_SECRET` | Required | — | HS256 signing secret (minimum 16 characters) |
| `JWT_EXPIRES_IN` | Optional | `24h` | JWT expiry passed to `jsonwebtoken` |
| `PAYMENT_WEBHOOK_SECRET` | Optional | — | HMAC-SHA256 secret for `POST /api/payments/webhook` (webhook returns `503 WEBHOOK_SECRET_NOT_CONFIGURED` if unset) |
| `ENABLE_EVAL_HOOKS` | Optional | `false` | `true`/`false`/`1`/`0`; mounts unauthenticated `POST /api/eval/actors` when enabled |
| `RATE_LIMIT_ENABLED` | Optional | `true` | `true`/`false`/`1`/`0`; enables fixed-window Redis rate limiting on auth and AI support routes |
| `RATE_LIMIT_LOGIN_PER_MIN` | Optional | `100` | Positive integer; max `POST /api/auth/login` requests per 60s window per client IP |
| `RATE_LIMIT_REGISTER_PER_MIN` | Optional | `60` | Positive integer; max `POST /api/auth/register` requests per 60s window per client IP |
| `RATE_LIMIT_SUPPORT_PER_MIN` | Optional | `60` | Positive integer; max `POST /api/support/ask` requests per 60s window per authenticated user ID |
| `GEMINI_API_KEY` | Optional | — | Enables Gemini tool-calling for `POST /api/support/ask` (blank treated as unset; falls back to templates) |
| `GEMINI_MODEL` | Optional | `gemini-3.5-flash-lite` | Gemini model name for AI support |
| `SEED_ADMIN_EMAIL` | Optional | `admin@tomato.local` | Admin email created by `npm run seed` |
| `SEED_ADMIN_PASSWORD` | Optional | — | Admin password (min 8 chars); required when running `npm run seed` |
| `SEED_DEMO_PASSWORD` | Optional | — | Demo customer/restaurant/rider password (min 8 chars); required when running `npm run seed` |

### Migrate, Seed, and Start

```bash
# Apply SQL migrations (src/server.js also runs migrations automatically on boot)
npm run migrate

# Seed admin, demo customer, demo restaurant, and demo rider
# Requires SEED_ADMIN_PASSWORD and SEED_DEMO_PASSWORD (min 8 chars each)
npm run seed

# Production start (API + in-process BullMQ worker)
npm start

# Development watch mode
npm run dev
```

## Quick API Walkthrough

The examples below assume `BASE_URL=http://127.0.0.1:3000` with `ENABLE_EVAL_HOOKS=true` and `PAYMENT_WEBHOOK_SECRET` configured. Replace placeholder values (`<...>`) with values returned from previous steps.

### 1. Create eval actors

```bash
curl -sS -X POST "$BASE_URL/api/eval/actors" \
  -H "Content-Type: application/json" \
  -d '{
    "riders": 1,
    "restaurants": 1,
    "customers": 1,
    "near": { "lat": 12.9716, "lng": 77.5946 },
    "rider_capacity": 2
  }'
```

Save: `CUSTOMER_TOKEN`, `RESTAURANT_ID`, `RESTAURANT_TOKEN`, `RIDER_ID`, `RIDER_TOKEN`.

### 2. Create an order (customer, `Idempotency-Key` required)

```bash
curl -sS -X POST "$BASE_URL/api/orders" \
  -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H "Idempotency-Key: walkthrough-order-001" \
  -H "Content-Type: application/json" \
  -d "{
    \"restaurant_id\": \"$RESTAURANT_ID\",
    \"items\": [
      { \"name\": \"Masala Dosa\", \"quantity\": 2, \"price\": 125.5 },
      { \"name\": \"Filter Coffee\", \"quantity\": 1, \"price\": 49.99 }
    ],
    \"delivery_location\": { \"lat\": 12.975, \"lng\": 77.599 }
  }"
```

Save `ORDER_ID` from the `201` response. The server computes `total` in integer paise (`300.99`).

### 3. Send a signed payment webhook

`X-Signature` must be `t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Sign the exact raw bytes you send:

```bash
RAW_BODY="{\"id\":\"evt_walkthrough_001\",\"type\":\"payment.succeeded\",\"data\":{\"order_id\":\"$ORDER_ID\",\"amount\":300.99}}"
TS=$(date +%s)
SIG=$(node -e "const c=require('crypto');const [s,t,b]=process.argv.slice(1);console.log(c.createHmac('sha256',s).update(t+'.'+b).digest('hex'));" "$PAYMENT_WEBHOOK_SECRET" "$TS" "$RAW_BODY")

curl -sS -X POST "$BASE_URL/api/payments/webhook" \
  -H "Content-Type: application/json" \
  -H "X-Signature: t=$TS,v1=$SIG" \
  --data-raw "$RAW_BODY"
```

Returns `200` with `{"received":true,"order_id":"...","payment_status":"SUCCEEDED"}`.

### 4. Restaurant accepts and marks order `READY`

```bash
curl -sS -X POST "$BASE_URL/api/orders/$ORDER_ID/status" \
  -H "Authorization: Bearer $RESTAURANT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "status": "ACCEPTED" }'

curl -sS -X POST "$BASE_URL/api/orders/$ORDER_ID/status" \
  -H "Authorization: Bearer $RESTAURANT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "status": "READY" }'
```

Transitioning to `READY` enqueues a dispatch job in BullMQ after the DB transaction commits.

### 5. Update rider location (rider only)

Eval actors start at `near`, and pings refresh the 60-second online TTL and publish live tracking updates:

```bash
curl -sS -X POST "$BASE_URL/api/riders/$RIDER_ID/location" \
  -H "Authorization: Bearer $RIDER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "lat": 12.9721, "lng": 77.5952 }'
```

### 6. List offers and accept (rider only)

```bash
curl -sS "$BASE_URL/api/riders/$RIDER_ID/offers" \
  -H "Authorization: Bearer $RIDER_TOKEN"
```

Save `OFFER_ID` from `{"offers":[{"offer_id":"...","order_id":"..."}]}` and accept it:

```bash
curl -sS -X POST "$BASE_URL/api/riders/$RIDER_ID/offers/$OFFER_ID/accept" \
  -H "Authorization: Bearer $RIDER_TOKEN"
```

Accepting sets `orders.rider_id` and increments `riders.active_load` while keeping `orders.status` as `READY`.

### 7. Rider picks up and delivers

```bash
curl -sS -X POST "$BASE_URL/api/orders/$ORDER_ID/status" \
  -H "Authorization: Bearer $RIDER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "status": "PICKED_UP" }'

curl -sS -X POST "$BASE_URL/api/orders/$ORDER_ID/status" \
  -H "Authorization: Bearer $RIDER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "status": "DELIVERED" }'
```

## Endpoints

Full request/response schemas and error examples are available at `/docs` (raw spec at `/openapi.json`).

| Method | Path | Auth / Role | Purpose |
| --- | --- | --- | --- |
| `GET` | `/ping` | None | Liveness probe (touches no DB or Redis) |
| `GET` | `/health` | None | Readiness probe (checks Postgres and Redis on demand) |
| `GET` | `/docs` | None | Swagger UI (redirects `/docs` to `/docs/`) |
| `GET` | `/openapi.json` | None | Raw OpenAPI 3.0.3 JSON specification |
| `POST` | `/api/auth/register` | None (`customer`, `restaurant`, `rider`) | Register user and issue JWT (`admin` rejected) |
| `POST` | `/api/auth/login` | None | Authenticate with email/password and issue JWT |
| `POST` | `/api/eval/actors` | None (only if `ENABLE_EVAL_HOOKS=true`) | Batch-create test riders, restaurants, and customers |
| `POST` | `/api/orders` | Bearer (`customer`) + `Idempotency-Key` | Create order with server-side total |
| `GET` | `/api/orders/:id` | Bearer (owner customer, restaurant, assigned rider, `admin`) | Fetch order details |
| `POST` | `/api/orders/:id/status` | Bearer (role/owner per transition, or `admin`) | Transition order status under row lock |
| `GET` | `/api/orders/:id/track` | Bearer or `?access_token=` (same access rules as `GET /api/orders/:id`) | SSE stream for status, rider location, and ETA |
| `POST` | `/api/payments/webhook` | `X-Signature` HMAC-SHA256 (no JWT) | Process `payment.succeeded` webhook |
| `POST` | `/api/riders/:id/location` | Bearer (`rider`, own `:id` only) | Store rider coords in Redis GEO (60s TTL) and publish |
| `GET` | `/api/riders/:id/offers` | Bearer (`rider` own `:id`, or `admin`) | List active unexpired `PENDING` offers for rider |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | Bearer (`rider`, own `:id` only) | Transactionally accept an offer and assign rider |
| `POST` | `/api/support/ask` | Bearer (`customer`, `admin`) | Grounded AI support answer (`admin` must send `order_id`) |
| `GET` | `/api/support/delays` | Bearer (`admin` only) | List currently delayed active orders (last 24h, max 100) |

## Live Tracking (SSE)

**Endpoint:** `GET /api/orders/:id/track`

### Authentication and Access Rules

- Accepts `Authorization: Bearer <token>` (takes precedence if present) or `?access_token=<token>` on this route only (for browser `EventSource`, which cannot set custom headers).
- Access rules match `GET /api/orders/:id`: owning `customer`, owning `restaurant`, assigned `rider`, or `admin`.
- Auth, validation, and permission errors are returned as standard JSON before SSE headers are flushed.
- Response headers: `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`.

### Events and Payloads

Exact JSON shapes emitted by `src/modules/tracking/tracking.service.js`, `src/modules/riders/riderLocation.store.js`, and `src/modules/tracking/eta.js`:

**`snapshot`** — sent once immediately after subscribing to `order:<id>:events` (and `rider:<riderId>:location` when assigned). For already-terminal orders (`DELIVERED` or `CANCELLED`), `rider_location` and `eta` are `null`, followed immediately by `end`.

```text
event: snapshot
data: {"id":"11111111-1111-4111-8111-111111111111","status":"READY","total":300.99,"payment_status":"SUCCEEDED","rider_id":"44444444-4444-4444-8444-444444444444","updated_at":"2026-12-26T07:35:00.000Z","rider_location":{"rider_id":"44444444-4444-4444-8444-444444444444","lat":12.9721,"lng":77.5952,"recorded_at":"2026-12-26T07:35:00.000Z","stale":false},"eta":{"seconds":780,"arrives_at":"2026-12-26T07:48:00.000Z","stage":"to_restaurant","stale":false}}
```

**`status`** — sent whenever `status`, `total`, `payment_status`, `rider_id`, or `updated_at` changes.

```text
event: status
data: {"id":"11111111-1111-4111-8111-111111111111","status":"PICKED_UP","total":300.99,"payment_status":"SUCCEEDED","rider_id":"44444444-4444-4444-8444-444444444444","updated_at":"2026-12-26T07:36:00.000Z"}
```

**`location`** — sent on every rider ping (zero Postgres queries), when a rider is newly assigned (if a location exists), on reconnect refresh if changed, and when a rider goes stale.

```text
event: location
data: {"rider_id":"44444444-4444-4444-8444-444444444444","lat":12.9735,"lng":77.597,"recorded_at":"2026-12-26T07:35:05.000Z","stale":false}
```

**`eta`** — sent after `status` and `location` changes (`stage` is `"finding_rider"`, `"to_restaurant"`, or `"to_customer"`). Uses haversine × 1.3 road factor at 20 km/h, 15 min prep, and 5 min assignment wait. Emits `null` on terminal orders.

```text
event: eta
data: {"seconds":300,"arrives_at":"2026-12-26T07:41:00.000Z","stage":"to_customer","stale":false}
```

**`end`** — sent when the order reaches `DELIVERED` or `CANCELLED`, immediately before closing the response.

```text
event: end
data: {"id":"11111111-1111-4111-8111-111111111111","status":"DELIVERED"}
```

### Heartbeat, Stale Riders, Stream End, and Reconnect

- **Heartbeat:** emits an SSE comment `: heartbeat\n\n` every 15 seconds with no database query.
- **Stale rider behaviour:** each ping schedules a 60-second timer (`RIDER_LOCATION_TTL_SECONDS`). If no newer ping arrives in 60 seconds, the stream emits a `location` event with `"stale": true` and a recalculated `eta` event with `"stale": true`. The next ping resets the timer and clears `stale` to `false`.
- **Stream end:** on `DELIVERED` or `CANCELLED`, the server detaches the rider subscription, emits `status`, then `eta` (`null`), then `end`, and closes the socket. Nothing is emitted after terminal status.
- **Reconnect behaviour:** a single shared Redis subscriber connection uses reference-counted channels (`order:<id>:events`, `rider:<riderId>:location`) with `autoResubscribe: false`. After a Redis reconnect, it explicitly resubscribes all active channels first, then triggers a DB order re-read and Redis location refresh (skipping any location older than the last live ping received).

### Examples

```bash
curl -N -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  "$BASE_URL/api/orders/$ORDER_ID/track"
```

```js
const url = `${BASE_URL}/api/orders/${orderId}/track?access_token=${encodeURIComponent(token)}`;
const es = new EventSource(url);

es.addEventListener('snapshot', (e) => console.log('snapshot', JSON.parse(e.data)));
es.addEventListener('status', (e) => console.log('status', JSON.parse(e.data)));
es.addEventListener('location', (e) => console.log('location', JSON.parse(e.data)));
es.addEventListener('eta', (e) => console.log('eta', JSON.parse(e.data)));
es.addEventListener('end', (e) => {
  console.log('end', JSON.parse(e.data));
  es.close();
});
```

## State Machine and Idempotency

### Order Transitions

All transitions run inside a Postgres transaction with `SELECT ... FOR UPDATE` on the order row (`src/modules/orders/orders.service.js`). Callers must also satisfy order access checks.

| From | To | Allowed Roles | Rules |
| --- | --- | --- | --- |
| `PLACED` | `ACCEPTED` | `restaurant`, `admin` | Requires `payment_status = SUCCEEDED` (else `409 PAYMENT_REQUIRED`) |
| `PLACED` | `CANCELLED` | `customer`, `restaurant`, `admin` | Refunds if paid |
| `ACCEPTED` | `READY` | `restaurant`, `admin` | Enqueues async dispatch post-commit |
| `ACCEPTED` | `CANCELLED` | `restaurant`, `admin` | Refunds if paid |
| `READY` | `PICKED_UP` | `rider`, `admin` | Requires assigned `rider_id` (else `409 ILLEGAL_TRANSITION`) |
| `READY` | `CANCELLED` | `admin` | Expires `PENDING` offers, releases `rider.active_load`, refunds if paid |
| `PICKED_UP` | `DELIVERED` | `rider`, `admin` | Releases `rider.active_load` |

`DELIVERED` and `CANCELLED` are terminal; any further transition returns `409 ILLEGAL_TRANSITION`. Cancellation is not allowed once `PICKED_UP`.

### Cancellation and Refund Rules

- Cancelling an order whose `payment_status` is `SUCCEEDED` atomically sets `payment_status = 'REFUNDED'` and records `payment_status_changed_to: "REFUNDED"` in `order_events.metadata`.
- Cancelling an order with an assigned rider decrements `riders.active_load` (`GREATEST(active_load - 1, 0)`).
- If a `payment.succeeded` webhook arrives for an order that is already `CANCELLED` while `payment_status` is `PENDING`, `payments.service.js` sets `payment_status = 'REFUNDED'` instead of `SUCCEEDED`. The webhook never changes `orders.status`.

### Idempotency-Key (`POST /api/orders`)

- Header is required (`1`–`255` trimmed characters; multiple headers are rejected).
- Uniqueness is scoped to `(user_id, key)` in `idempotency_keys`.
- Replaying the same key with the same canonical JSON body (SHA-256 hash of sorted keys) returns the saved `201` order response.
- Reusing the same key with a different body returns `409 IDEMPOTENCY_KEY_REUSED`.
- Concurrent requests with the same in-flight key return `409 IDEMPOTENCY_IN_PROGRESS` (or wait until commit/rollback).
- If the transaction fails (e.g., `404 RESTAURANT_NOT_FOUND`), it rolls back and frees the key.

### Payment Webhook Replay Behaviour (`POST /api/payments/webhook`)

- Mounted before `express.json()` using `express.raw({ type: '*/*' })` to verify the exact raw request bytes.
- Signature uses constant-time `timingSafeEqual` on `HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, "<t>.<raw body>")` with a ±300-second timestamp window. Invalid/missing/expired signatures return `401 INVALID_SIGNATURE`.
- Event IDs are recorded in `payment_events` (`UNIQUE (event_id)`). Replaying a processed `id` returns `409 DUPLICATE_EVENT`.
- Amount is compared strictly in integer paise; mismatches return `400 AMOUNT_MISMATCH` and roll back so the event ID is not consumed.

### Error Format

All non-2xx responses use one JSON envelope (`src/shared/errors.js`):

```json
{
  "error": {
    "code": "ILLEGAL_TRANSITION",
    "message": "Cannot transition order from PLACED to READY",
    "details": null
  }
}
```

## Rate Limiting

Implemented in `src/shared/rateLimit.js` using the shared `ioredis` client and one atomic Lua script (`INCR`, `PEXPIRE` when no TTL is set, return `{ count, pttl }`). Keys follow `ratelimit:<route>:<ip or userId>` (`login`, `register`, `support`).

| Route | Default Limit | Counted Per | Middleware Position |
| --- | --- | --- | --- |
| `POST /api/auth/login` | `100` / 60s | Client IP | Before body validation |
| `POST /api/auth/register` | `60` / 60s | Client IP | Before body validation |
| `POST /api/support/ask` | `60` / 60s | Authenticated user ID | After `authenticate` and `requireRole`, before body validation |

No other routes are rate limited (including `/api/support/delays`, orders, riders, offers, payments, tracking, eval, docs, `/health`, and `/ping`).

- **Environment variables:** `RATE_LIMIT_ENABLED` (default `true`; accepts `true`, `false`, `1`, `0`), `RATE_LIMIT_LOGIN_PER_MIN` (`100`), `RATE_LIMIT_REGISTER_PER_MIN` (`60`), and `RATE_LIMIT_SUPPORT_PER_MIN` (`60`) — positive integers validated in `src/config/env.js`.
- **Fixed window behaviour:** uses a fixed 60-second window, so a short burst across a window boundary can reach about twice the configured limit.
- **Fail-open:** if Redis errors or the full check (including connecting) takes over 500ms, the request is allowed through without rate limit headers and a short warning is logged (with no IPs, user IDs, or secrets).
- **Client IP:** uses `CF-Connecting-IP` when it is a single valid IP (`net.isIP`), otherwise falls back to `req.ip` (`trust proxy` is not enabled and `X-Forwarded-For` is never read). This is safe only behind a proxy that sets `CF-Connecting-IP`.
- **Purpose:** the defaults are deliberately generous so automated test runs stay comfortably below them; they only slightly slow password guessing.
- **Headers & 429 response:** limited routes return `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `X-RateLimit-Reset` (seconds). Requests over the limit return `429` with `Retry-After` and `{ "error": { "code": "RATE_LIMITED", "message": "...", "details": { "retryAfterSeconds": <seconds> } } }`.
- **Quick live check** (the `X-RateLimit-*` headers appear on the `400` response without creating users):
  ```bash
  curl -i -X POST https://tomato-live-lb71.onrender.com/api/auth/login -H "Content-Type: application/json" -d "{}"
  ```
- **Testing:** start a local server with all three limits set to `5` (`RATE_LIMIT_LOGIN_PER_MIN=5 RATE_LIMIT_REGISTER_PER_MIN=5 RATE_LIMIT_SUPPORT_PER_MIN=5`) and run `node scripts/test-ratelimit.js <BASE_URL>`. Requires `JWT_SECRET` in env so the script can sign short-lived test tokens without creating database users.

## Design Answers

### How double assignment and over-capacity are prevented

- **Global lock order:** `dispatchOrder()`, `acceptOffer()`, and `transitionOrderStatus()` lock rows in the order `orders -> offers -> riders`, preventing deadlocks under concurrent dispatch, accept, and cancel.
- **Offer creation (`dispatchOrder`):** locks the order row (`FOR UPDATE OF o`), expires overdue `PENDING` offers, skips riders in a 10s cooldown after an expired offer for that order, ranks fewest offers then nearest within 5 km, locks each candidate rider with `FOR UPDATE SKIP LOCKED`, and only then runs a **separate** `SELECT COUNT(*)` of unexpired `PENDING` offers under `READ COMMITTED` so `active_load + pending < capacity`.
- **Database invariants:** partial unique indexes `idx_offers_one_pending_per_order` and `idx_offers_one_accepted_per_order` prevent duplicate active/accepted offers per order; `riders_active_load_bounds` enforces `0 <= active_load <= capacity`.
- **Offer acceptance (`acceptOffer`):** locks order, offer, and rider; checks `order.status === 'READY' && order.rider_id === null` and `rider.active_load < rider.capacity`; replays return `200` idempotently when already `ACCEPTED` by the same rider.

### What happens when a rider accepts after the 30s timeout

- `acceptOffer()` checks `expires_at <= clock_timestamp()` **after** holding the `orders`, `offers`, and `riders` row locks, so a late accept returns `409 OFFER_EXPIRED` even if the delayed BullMQ `offer-timeout` job has not run yet.
- When `offer-timeout` runs, `expireOfferIfOverdue()` re-checks `expires_at <= NOW()` (re-delaying if it fired early), marks the offer `EXPIRED`, and immediately calls `dispatchOrder()` to offer the order to the next eligible rider (applying the 10-second cooldown to the expired rider).
- Calling accept after expiry returns `409 OFFER_EXPIRED`. If the order was already taken or cancelled, it returns `409 ORDER_UNAVAILABLE`.

### How location writes scale

- **What happens per ping today:** `POST /api/riders/:id/location` performs zero Postgres queries. It runs one atomic Redis `MULTI/EXEC` round trip (`GEOADD riders:geo`, `SET rider:seen:<id> <ms> EX 60`, `PUBLISH rider:<id>:location`). Nearest-rider dispatch queries use an atomic Redis Lua script (`GEOSEARCH` + `EXISTS rider:seen:<id>` + batched `ZREM` of stale entries).
- **What we would do next at larger scale (not built):** shard Redis GEO by city/region/geohash cell to avoid a single-thread hot key; separate high-rate location ingestion from pub/sub; coalesce or downsample pings before fanning out to SSE clients; add a write-behind buffer if historical GPS traces are ever stored in Postgres/object storage; and bound/cache `pg.Pool` size and batch nearby checks if concurrent dispatch volume outgrows one worker process.

## AI Support

Implemented in `src/modules/support/` (`POST /api/support/ask` and admin-only `GET /api/support/delays`).

- **Access check first:** `askSupport()` resolves `order_id` (required for `admin`; defaults to the customer's latest active/recent order if omitted) and enforces `canAccessOrder()` before calling Gemini.
- **Parameterless tools:** `getOrderStatus`, `getOrderTimeline`, `getRiderEta`, and `getDelayReason` are bound server-side strictly to the resolved, access-checked order and authenticated user. Redis failures do not fail support requests (`redis_available: false`).
- **Grounding & Gemini loop:** uses `@google/genai` with a manual tool-calling loop (`maxToolRounds = 3`, `6s` total timeout), preserves `thoughtSignature` and `call.id`, treats the customer question and cancellation reasons as untrusted data, and rejects responses that made zero tool calls.
- **Output guard (`answerGuard.js`):** rejects empty answers, answers over 800 characters, `CANCELLED` answers missing the exact cancellation reason when one exists, and answers asserting a contradicting current status (while allowing negations, future/conditional wording, and past-tense earlier stages).
- **Template fallback (`templates.js`):** if `GEMINI_API_KEY` is unset, Gemini times out/429s/errors, makes no tool calls, or fails the output guard, the endpoint returns a plain-English answer built strictly from verified `facts` with `"source": "template"`.
- **Delay reasons (`delayReasons.js`):**
  - `PAYMENT_PENDING` (`PLACED`, unpaid > 2 min)
  - `RESTAURANT_NOT_ACCEPTED` (`PLACED`, paid > 5 min)
  - `KITCHEN_DELAY` (`ACCEPTED` > 15 min)
  - `NO_RIDER_AVAILABLE` (`READY`, no rider > 5 min)
  - `RIDER_LOCATION_UNAVAILABLE` (`READY`/`PICKED_UP`, rider assigned, Redis up, no live location)
  - `AWAITING_PICKUP` (`READY`, rider assigned > 10 min)
  - `SLOW_DELIVERY` (`PICKED_UP`, elapsed > travel time + 10 min)
  - `ON_TIME` / `NOT_APPLICABLE` (terminal orders)
  - `GET /api/support/delays` (admin only) scans non-terminal orders from the last 24 hours, batch-reads rider locations from Redis, and returns up to 100 delayed entries sorted longest-in-stage first.

## Testing and Simulator

Warning: the API verification scripts and simulator **create real orders, actors, and payment events**. When running locally, point `DATABASE_URL` and `REDIS_URL` at a database and Redis instance separate from live.

No test runner is wired up in `package.json`. Run the scripts directly against a running server (pass the base URL as the first argument or via `BASE_URL`; scripts default to `http://127.0.0.1:3000`):

| Script | Command | Key Env Vars | What It Checks |
| --- | --- | --- | --- |
| `scripts/test-eta.js` | `node scripts/test-eta.js` | None (pure unit) | ETA formula, stages, stale/missing fallback, terminal orders |
| `scripts/test-docs.js` | `node scripts/test-docs.js <BASE_URL>` | `BASE_URL` | `/docs`, assets, `/openapi.json`, `$ref`s, route/method parity, no secret literals |
| `scripts/test-orders.js` | `node scripts/test-orders.js <BASE_URL>` | `BASE_URL` | Order creation, `Idempotency-Key` replay/conflict, access control |
| `scripts/test-status.js` | `node scripts/test-status.js <BASE_URL>` | `BASE_URL`, `DATABASE_URL`, `SEED_ADMIN_PASSWORD`, optional `SEED_ADMIN_EMAIL`, `REDIS_URL` (local) | State machine transitions, races, cancel/refund/load release, local BullMQ enqueue |
| `scripts/test-payments.js` | `node scripts/test-payments.js <BASE_URL>` | `BASE_URL`, `DATABASE_URL`, `PAYMENT_WEBHOOK_SECRET` | Webhook HMAC, timestamp window, replay `409`, amount mismatch, concurrency |
| `scripts/test-locations.js` | `node scripts/test-locations.js <BASE_URL>` | `BASE_URL`, optional `SEED_ADMIN_PASSWORD`, `SEED_ADMIN_EMAIL`, `REDIS_URL` (local) | Location pings, auth/bounds, local Redis GEO nearby/stale/pruning |
| `scripts/test-dispatch.js` | `node scripts/test-dispatch.js <BASE_URL>` | `BASE_URL`, `SEED_ADMIN_PASSWORD`, optional `SEED_ADMIN_EMAIL`, `PAYMENT_WEBHOOK_SECRET`, `DATABASE_URL`/`REDIS_URL` (local) | Nearest rider, radius/offline exclusion, 30s timeout rotation, 16 parallel `READY` orders, local >1h cutoff. **Run locally only.** |
| `scripts/test-accept.js` | `node scripts/test-accept.js <BASE_URL>` | `BASE_URL`, `SEED_ADMIN_PASSWORD`, optional `SEED_ADMIN_EMAIL`, `PAYMENT_WEBHOOK_SECRET`, `DATABASE_URL`/`REDIS_URL` (local) | Happy path, 10 parallel idempotent accepts, overdue/30s late accept, accept-vs-cancel race, 20 parallel orders across 6 riders |
| `scripts/test-tracking.js` | `node scripts/test-tracking.js <BASE_URL>` | `BASE_URL`, `SEED_ADMIN_PASSWORD`, optional `SEED_ADMIN_EMAIL`, `PAYMENT_WEBHOOK_SECRET`, `REDIS_URL` (local) | SSE auth/errors, header & query token, live location/ETA, rider isolation, cancel/terminal streams, 60s stale/recovery |
| `scripts/test-support.js` | `node scripts/test-support.js <BASE_URL>` | `BASE_URL`, `SEED_ADMIN_PASSWORD`, optional `SEED_ADMIN_EMAIL`, `PAYMENT_WEBHOOK_SECRET`, `GEMINI_API_KEY`, `DATABASE_URL` (local) | Delay boundaries, templates, output guard, fake Gemini contracts/fallbacks, API lifecycle, `/delays`, Gemini smoke test |
| `scripts/test-ratelimit.js` | `node scripts/test-ratelimit.js <BASE_URL>` | `BASE_URL`, `JWT_SECRET`, optional `TEST_RATE_LIMIT` (`5`) | Header countdown, `429 RATE_LIMITED` + `Retry-After`, separate route/user counters, `X-Forwarded-For` ignored, invalid `CF-Connecting-IP` fallback, unlimited routes (run against server with all three limits set to `5`) |
| `scripts/simulate.js` | `npm run simulate` | `PAYMENT_WEBHOOK_SECRET` (required), `BASE_URL`, `ORDERS` (200), `RIDERS` (100), `DURATION_SECONDS` (120), `MAX_RUNTIME_SECONDS` (420) | Moving riders (5s pings, 2s offer polls), bounded concurrency, stall abort, invariant verification |

### Live Simulator Result (`run 0ef23719`)

Executed against Render with `ORDERS=300`, `RIDERS=100`, `DURATION_SECONDS=120`:

- **Delivered:** `300/300`
- **Double assignments:** `0`
- **Capacity breaches:** `0`
- **HTTP 5xx responses:** `0`
- **READY-to-offer latency:** p50 `1082ms`, p95 `2050ms`
- **READY-to-accept latency:** p95 `2246ms`

`scripts/test-dispatch.js` was run locally only.

## Deployment Notes and Known Limitations

### Deployment (Render, Neon, Render Key Value)

- **Hosting:** single Render free web service (Singapore) running `npm start` (`src/server.js`: migrations + Express API + in-process BullMQ worker).
- **Database:** Neon Postgres (`DATABASE_URL`). `pg.Pool` is lazy with `idleTimeoutMillis: 15000` and no background polling; `GET /ping` touches neither Postgres nor Redis so Neon can scale to zero.
- **Redis:** Render Key Value (`REDIS_URL`). Shared client fails fast (`enableOfflineQueue: false`, `2s` timeouts); BullMQ worker uses a dedicated connection (`maxRetriesPerRequest: null`).
- **Shutdown:** `SIGTERM`/`SIGINT` closes open SSE streams before `server.close()`, stops the BullMQ worker, and closes tracking subscriber, queue producer, Postgres pool, and Redis client with a 10-second force-exit timer.

### Known Limitations

- **Bonus features not built:** route batching (2 orders per rider) and surge-aware dispatch are not implemented. Rate limiting is verified live (commit `35fef5e`).
- **`POST /api/eval/actors` has no auth:** keep `ENABLE_EVAL_HOOKS=false` outside evaluation. All eval riders and restaurants share exact `near.{lat,lng}` coordinates, and Redis GEO is populated after Postgres `COMMIT` (a Redis outage leaves DB actors committed with no geo entry).
- **Lazy `riders:geo` pruning:** riders whose 60s `rider:seen:<id>` key expires remain in `riders:geo` until a nearby query covers their area or they ping again.
- **`PAYMENT_WEBHOOK_SECRET` optional at boot:** the server starts without it and returns `503 WEBHOOK_SECRET_NOT_CONFIGURED` on webhook calls until configured.
- **Default `pg.Pool` size:** `src/db/postgres.js` leaves `max` unset (default `10` connections shared by the API and worker concurrency `5`). High cross-region RTT saturated the pool in local runs against remote Neon, though this did not reproduce in-region on Render (`run 0ef23719`).
- **Transactional migrations:** `src/db/migrate.js` wraps each `.sql` file in a transaction, so non-transactional DDL such as `CREATE INDEX CONCURRENTLY` cannot run inside it.
- **No `updated_at` DB trigger:** queries update `updated_at` explicitly.
- **`package.json` metadata:** `"main"` is still `"index.js"` and `"test"` exits with status `1`.
