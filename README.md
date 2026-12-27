# Tomato Live

Backend API for food-order dispatch, live rider tracking, signed payment webhooks, and grounded AI order support.

- **Live URL:** https://tomato-live-lb71.onrender.com
- **API docs (Swagger UI):** https://tomato-live-lb71.onrender.com/docs (raw OpenAPI 3.0.3 spec: `/openapi.json`)
- **Readiness check (Postgres + Redis):** https://tomato-live-lb71.onrender.com/health
- **Liveness ping (no DB or Redis):** https://tomato-live-lb71.onrender.com/ping

Note: runs on a Render free web service and may take about a minute to wake after sitting idle.

## Architecture

Tomato Live runs as a single Node.js process (`src/server.js`) hosting the Express 5 API and an in-process BullMQ dispatch worker, backed by Postgres (Neon) and Redis (Render Key Value).

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the system diagram, data model (ER diagram, constraints, indexes), key flows, trade-offs, and known limits.

## Setup and Run

### Prerequisites

- Node.js (ESM support; `node --watch` for `npm run dev`)
- PostgreSQL 13+ (uses `gen_random_uuid()`)
- Redis 6.2+ (uses `GEOSEARCH`)

### Install and Configure

```bash
npm install
cp .env.example .env
```

Fill in `.env` (validated at startup in `src/config/env.js`; never commit `.env`):

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `NODE_ENV` | Optional | `development` | `development`, `test`, or `production` |
| `HOST` | Optional | `0.0.0.0` | HTTP bind host |
| `PORT` | Optional | `3000` | HTTP bind port (`1`–`65535`) |
| `DATABASE_URL` | Required | — | PostgreSQL connection string |
| `REDIS_URL` | Required | — | Redis connection string |
| `JWT_SECRET` | Required | — | HS256 signing secret (min 16 chars) |
| `JWT_EXPIRES_IN` | Optional | `24h` | JWT expiry duration |
| `PAYMENT_WEBHOOK_SECRET` | Optional | — | HMAC-SHA256 secret for `POST /api/payments/webhook` (returns `503` if unset) |
| `ENABLE_EVAL_HOOKS` | Optional | `false` | Mounts unauthenticated `POST /api/eval/actors` when `true` |
| `RATE_LIMIT_ENABLED` | Optional | `true` | Enables fixed-window Redis rate limiting (`true`/`false`/`1`/`0`) |
| `RATE_LIMIT_LOGIN_PER_MIN` | Optional | `100` | Max `POST /api/auth/login` requests per 60s per IP |
| `RATE_LIMIT_REGISTER_PER_MIN` | Optional | `60` | Max `POST /api/auth/register` requests per 60s per IP |
| `RATE_LIMIT_SUPPORT_PER_MIN` | Optional | `60` | Max `POST /api/support/ask` requests per 60s per user |
| `GEMINI_API_KEY` | Optional | — | Enables Gemini tool-calling for `POST /api/support/ask` (falls back to templates) |
| `GEMINI_MODEL` | Optional | `gemini-3.5-flash-lite` | Gemini model name |
| `SEED_ADMIN_EMAIL` | Optional | `admin@tomato.local` | Admin email for `npm run seed` |
| `SEED_ADMIN_PASSWORD` | For seed | — | Admin password (min 8 chars) |
| `SEED_DEMO_PASSWORD` | For seed | — | Customer/restaurant/rider demo password (min 8 chars) |

### Migrate, Seed, and Start

```bash
# Run SQL migrations (src/server.js also runs them automatically on boot)
npm run migrate

# Seed admin, demo customer, demo restaurant, and demo rider
npm run seed

# Start API + in-process BullMQ worker
npm start

# Development watch mode
npm run dev
```

## Test Logins

Seeded by `src/db/seed.js`. All three non-admin demo logins were verified against `https://tomato-live-lb71.onrender.com/api/auth/login` (`200 OK`).

| Role | Email | Password |
| --- | --- | --- |
| `customer` | `customer@tomato.local` | `12345qwe` |
| `restaurant` | `restaurant@tomato.local` | `12345qwe` |
| `rider` | `rider@tomato.local` | `12345qwe` |
| `admin` | `admin@tomato.local` (or `SEED_ADMIN_EMAIL`) | _not published_ |

## Feature Status

| Area | Status | Notes |
| --- | --- | --- |
| M1 Auth, roles, validation, error format | verified live | `POST /api/auth/register` rejects `admin`; single `{ error: { code, message, details } }` envelope |
| M2 Order state machine & idempotency | verified live | Legal transitions under `FOR UPDATE`; `Idempotency-Key` on `POST /api/orders` |
| M3 Rider locations | verified live | Redis GEO + 60s TTL; Lua nearby query with atomic stale pruning |
| M4 Dispatch worker, 30s timeout, safe accept | verified live | BullMQ worker in-process; global lock order `orders -> offers -> riders` |
| M5 Live tracking (SSE) & ETA | verified live | Status, location, ETA, 15s heartbeat, 60s stale detection |
| M6 Payment webhook | verified live | Raw-body HMAC-SHA256, ±300s window, `409 DUPLICATE_EVENT` on replay |
| M7 AI support & delay classification | verified live | `@google/genai` tool-calling with output guard and template fallback |
| Docs (`/docs`, `/openapi.json`) | verified live | OpenAPI 3.0.3 spec and Swagger UI |
| G1 Dispatch race tests | tested locally | `test-accept.js` verified live; `test-dispatch.js` tested locally only |
| G2 Load simulator (`scripts/simulate.js`) | verified live | Render `300` orders / `100` riders: `300/300` delivered, `0` double assignments, `0` capacity breaches, `0` 5xx |
| Bonus: Rate limiting | verified live | Fixed 60s Redis Lua window on login, register, and support ask |
| Bonus: Batching (2 orders/route) | not started | Not implemented |
| Bonus: Surge-aware dispatch | not started | Not implemented |

To see rate limiting: `curl -i -X POST https://tomato-live-lb71.onrender.com/api/auth/login -H "Content-Type: application/json" -d "{}"` (the `X-RateLimit-*` headers appear on the 400 response).

## Endpoints

Full request/response schemas and error examples are at `/docs` (`/openapi.json`).

| Method | Path | Auth / Role | Purpose |
| --- | --- | --- | --- |
| `GET` | `/ping` | None | Liveness probe (no DB/Redis) |
| `GET` | `/health` | None | Readiness probe (Postgres + Redis) |
| `GET` | `/docs` | None | Swagger UI |
| `GET` | `/openapi.json` | None | Raw OpenAPI 3.0.3 JSON |
| `POST` | `/api/auth/register` | None (`customer`, `restaurant`, `rider`) | Register and issue JWT (60/min/IP) |
| `POST` | `/api/auth/login` | None | Log in and issue JWT (100/min/IP) |
| `POST` | `/api/eval/actors` | None (`ENABLE_EVAL_HOOKS=true` only) | Batch-create test riders, restaurants, customers |
| `POST` | `/api/orders` | Bearer (`customer`) + `Idempotency-Key` | Create order (server computes total) |
| `GET` | `/api/orders/:id` | Bearer (owner, restaurant, assigned rider, `admin`) | Fetch order |
| `POST` | `/api/orders/:id/status` | Bearer (role/owner per transition, or `admin`) | Transition status (`PLACED` → `ACCEPTED` → `READY` → `PICKED_UP` → `DELIVERED`, plus `CANCELLED`) |
| `GET` | `/api/orders/:id/track` | Bearer or `?access_token=` (same rules as `GET /api/orders/:id`) | SSE tracking stream |
| `POST` | `/api/payments/webhook` | `X-Signature: t=<unix>,v1=<hex HMAC-SHA256>` | Process `payment.succeeded` (raw body) |
| `POST` | `/api/riders/:id/location` | Bearer (`rider`, own `:id`) | Update Redis GEO location (60s TTL) and publish |
| `GET` | `/api/riders/:id/offers` | Bearer (`rider` own `:id`, or `admin`) | List active unexpired `PENDING` offers |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | Bearer (`rider`, own `:id`) | Accept offer and assign rider |
| `POST` | `/api/support/ask` | Bearer (`customer`, `admin`) | Grounded AI support answer (60/min/user; `admin` must send `order_id`) |
| `GET` | `/api/support/delays` | Bearer (`admin`) | List delayed active orders (last 24h, max 100) |

Quick error format: all non-2xx responses return `{ "error": { "code": "...", "message": "...", "details": null } }`.

## SSE Live Tracking

Connect to `GET /api/orders/:id/track` with `Authorization: Bearer <token>` (preferred) or `?access_token=<token>` (for browser `EventSource`). Auth, validation, and permission errors return JSON before SSE headers are flushed.

Events emitted:

- `snapshot` — initial order state plus `rider_location` and `eta` (`null` for terminal orders).
- `status` — emitted when `status`, `total`, `payment_status`, `rider_id`, or `updated_at` changes.
- `location` — emitted on rider pings (`stale: false`), reconnect refresh if changed, or after 60s without a ping (`stale: true`).
- `eta` — recalculated after `status` and `location` changes (`stage`: `finding_rider`, `to_restaurant`, or `to_customer`); `null` on terminal orders.
- `end` — sent right before closing when the order reaches `DELIVERED` or `CANCELLED`.
- Heartbeat comment `: heartbeat` every 15s (no DB query).

```bash
curl -N -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  "$BASE_URL/api/orders/$ORDER_ID/track"
```

```js
const url = `${BASE_URL}/api/orders/${orderId}/track?access_token=${encodeURIComponent(token)}`;
const es = new EventSource(url);
for (const type of ['snapshot', 'status', 'location', 'eta']) {
  es.addEventListener(type, (e) => console.log(type, JSON.parse(e.data)));
}
es.addEventListener('end', (e) => {
  console.log('end', JSON.parse(e.data));
  es.close();
});
```

## Testing and Simulator

The API scripts and simulator create real actors, orders, and payment events. For local runs, point `DATABASE_URL` and `REDIS_URL` at a separate local database and Redis instance.

`package.json` has no test runner wired up (`npm test` exits `1`). Run scripts directly against a running server (defaults to `http://127.0.0.1:3000`):

| Command | Env Vars | Notes |
| --- | --- | --- |
| `node scripts/test-eta.js` | None | Pure unit tests for ETA |
| `node scripts/test-docs.js <BASE_URL>` | `BASE_URL` | `/docs`, assets, `/openapi.json`, route parity |
| `node scripts/test-orders.js <BASE_URL>` | `BASE_URL` | Order creation, idempotency, access control |
| `node scripts/test-status.js <BASE_URL>` | `BASE_URL`, `DATABASE_URL`, `SEED_ADMIN_PASSWORD`, optional `SEED_ADMIN_EMAIL`, `REDIS_URL` (local) | Transitions, races, cancel/refund, local BullMQ enqueue |
| `node scripts/test-payments.js <BASE_URL>` | `BASE_URL`, `DATABASE_URL`, `PAYMENT_WEBHOOK_SECRET` | HMAC, timestamp window, replay `409`, amount mismatch |
| `node scripts/test-locations.js <BASE_URL>` | `BASE_URL`, optional `SEED_ADMIN_PASSWORD`, `SEED_ADMIN_EMAIL`, `REDIS_URL` (local) | Location pings, bounds, local GEO nearby/stale prune |
| `node scripts/test-dispatch.js <BASE_URL>` | `BASE_URL`, `SEED_ADMIN_PASSWORD`, optional `SEED_ADMIN_EMAIL`, `PAYMENT_WEBHOOK_SECRET`, `DATABASE_URL`/`REDIS_URL` (local) | Nearest rider, 30s timeout rotation, 16 parallel orders, >1h cutoff. **Tested locally only.** |
| `node scripts/test-accept.js <BASE_URL>` | `BASE_URL`, `SEED_ADMIN_PASSWORD`, optional `SEED_ADMIN_EMAIL`, `PAYMENT_WEBHOOK_SECRET`, `DATABASE_URL`/`REDIS_URL` (local) | Happy path, idempotent accepts, late accept, accept-vs-cancel race, 20 parallel orders |
| `node scripts/test-tracking.js <BASE_URL>` | `BASE_URL`, `SEED_ADMIN_PASSWORD`, optional `SEED_ADMIN_EMAIL`, `PAYMENT_WEBHOOK_SECRET`, `REDIS_URL` (local) | SSE auth, live location/ETA, rider isolation, terminal & 60s stale recovery |
| `node scripts/test-support.js <BASE_URL>` | `BASE_URL`, `SEED_ADMIN_PASSWORD`, optional `SEED_ADMIN_EMAIL`, `PAYMENT_WEBHOOK_SECRET`, `GEMINI_API_KEY`, `DATABASE_URL` (local) | Delay boundaries, guard, templates, fake Gemini, `/delays`, live Gemini smoke test |
| `node scripts/test-ratelimit.js <BASE_URL>` | `BASE_URL`, `JWT_SECRET`, optional `TEST_RATE_LIMIT` (`5`) | Run against a server started with all three rate limits set to `5` |
| `npm run simulate` | `PAYMENT_WEBHOOK_SECRET` (required), `BASE_URL`, `ORDERS` (`200`), `RIDERS` (`100`), `DURATION_SECONDS` (`120`), `MAX_RUNTIME_SECONDS` (`420`) | Load and concurrency simulator |

### Live Simulator Result (`run 0ef23719`)

Ran on Render with `ORDERS=300`, `RIDERS=100`, `DURATION_SECONDS=120`:

- Delivered: `300/300`
- Double assignments: `0`
- Capacity breaches: `0`
- HTTP 5xx responses: `0`
- READY-to-offer latency: p50 `1082ms`, p95 `2050ms`
- READY-to-accept latency: p95 `2246ms`

## AI Usage Log

- **Claude:** planning and decisions. I discussed the problem statement and possible approaches with it, we settled on one, and it wrote the implementation prompts. I brought my test results back to it before moving to the next feature.
- **Antigravity:** wrote the code, tests and docs from those prompts, and ran tests.
- **Me:** took part in the design decisions, manually tested the features and reported the results.
