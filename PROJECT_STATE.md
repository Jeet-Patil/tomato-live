# PROJECT_STATE.md

Reference snapshot for new chats. Keep accurate and concise; do not store secret values here.

## 1. Overview
- Building **Tomato Live**: order dispatch and live tracking backend (`BRIEF.md`).
- Scope: 50,000 orders/day city scale; order state machine + idempotent creation, async queue-driven dispatch (no double assignment, respect rider capacity, 30s offer timeout), high-frequency rider location pings (60s offline detection), realtime tracking + ETA (SSE/WS), signed/idempotent payment webhook, grounded AI support, and OpenAPI docs at `/docs`.
- **Deadline:** 27 Dec 2026, 11:59 PM IST.

## 2. Stack and Hosting
- **Runtime:** Node.js (ESM, plain JavaScript), Express 5, Zod v4, `bcryptjs`, `jsonwebtoken`, `@google/genai`, `swagger-ui-express`.
- **Database:** Neon Postgres via `pg` (raw SQL, no ORM).
- **Cache / Queue:** Render Key Value (Redis-compatible) via `ioredis` + BullMQ (`bullmq` v6).
- **Process model:** Single Render free web service (Singapore) running both the Express API and the in-process BullMQ worker.
- **Live URL:** `https://tomato-live-lb71.onrender.com`
- **Entrypoint / scripts:** `src/server.js` (`npm start`, `npm run dev`, `npm run migrate`, `npm run seed`, `npm run simulate`).

## 3. Folder Structure
- `src/app.js` — Express app factory (`/ping`, `/openapi.json`, `/docs`, `/health`, `/api/payments` before `express.json()`, `/api/auth`, `/api/orders` + tracking SSE route, `/api/riders`, `/api/support`, conditional `/api/eval`, error handlers).
- `src/server.js` — Bootstraps migrations, HTTP server (`0.0.0.0:$PORT`), in-process BullMQ worker, and `SIGTERM`/`SIGINT` shutdown (closes SSE streams before `server.close()` and closes tracking subscriber).
- `src/config/env.js` — Loads `.env` via `dotenv/config` and validates env vars with Zod.
- `src/db/` — `postgres.js` (lazy `pg.Pool`), `redis.js` (lazy fail-fast `ioredis`, single-flight `ensureRedisConnected`, timeout helper, BullMQ factory), `migrate.js`, `seed.js`, `migrations/001_initial_schema.sql`, `migrations/002_add_order_items.sql`.
- `src/routes/health.js` — On-demand `GET /health` checking Postgres (`SELECT 1`) and Redis (`PING`).
- `src/shared/` — `errors.js` (`AppError`, `{ error: { code, message, details } }`), `errorHandler.js`, `validate.js` (`validateBody`, `validateParams`), `rateLimit.js` (fixed-window Redis Lua rate limiter, fail-open 500ms timeout, `CF-Connecting-IP` with `req.ip` fallback).
- `src/modules/auth/` — Register/login routes (rate limited before validation), Zod schemas, bcrypt/JWT service, `authenticate` & `requireRole` middleware.
- `src/modules/riders/` — `GET /api/riders/:id/offers`, `POST /api/riders/:id/location` (Redis-only, `rider` own `:id`, 503 fail-fast), `POST /api/riders/:id/offers/:offerId/accept` (transactional `order → offer → rider` locks, `clock_timestamp()` expiry check, idempotent replay), schemas/service, and `riderLocation.store.js` (atomic `MULTI/EXEC` Redis GEO + 60s TTL + `PUBLISH rider:<id>:location`, `getRiderLocation`, atomic Lua `findNearbyOnlineRiders` with stale pruning).
- `src/modules/eval/` — `POST /api/eval/actors` route/schema/service (mounted only when `ENABLE_EVAL_HOOKS=true`).
- `src/modules/dispatch/` — `queue.js` (non-blocking BullMQ producer on queue `dispatch`, single-flight ready handshake, unique `dispatch-<orderId>-<uuid>` jobs, deduplicated `retry-<orderId>` & `timeout-<offerId>` jobs with `removeOnComplete`/`removeOnFail`, stale-job cleanup, failure recovery hook), `dispatch.service.js` (`dispatchOrder`, `expireOfferIfOverdue`, `recoverPendingDispatch` with 1h cutoff), and `worker.js` (in-process BullMQ worker processing offers, timeouts, retries via `moveToDelayed`/`DelayedError`, and demand-driven recovery sweep).
- `src/modules/orders/` — `POST /api/orders` (transactional idempotency, server-side paise total, `order_events`), `GET /api/orders/:id`, `getOrderForTracking` (reuses `canAccessOrder`, joins `restaurants` for coords + `accepted_at`), and `POST /api/orders/:id/status` (`SELECT ... FOR UPDATE`, state machine, cancel/refund/load release/offer expiry, post-commit dispatch enqueue and order event publish).
- `src/modules/payments/` — `POST /api/payments/webhook` (raw-body HMAC-SHA256 verification, 300s timestamp window, `FOR UPDATE` order lock, `payment_events` dedup returning `409 DUPLICATE_EVENT`, integer-paise amount check).
- `scripts/test-orders.js` — Orders create/view API verification script (takes `BASE_URL`).
- `scripts/test-status.js` — Order status transitions, race, cancel/refund/load-release, and local BullMQ enqueue verification script (takes `BASE_URL`).
- `scripts/test-payments.js` — Payment webhook signature, replay, concurrency, amount mismatch, and lifecycle verification script (takes `BASE_URL`).
- `scripts/test-locations.js` — Rider location ping API and local Redis `findNearbyOnlineRiders` (nearest-first, radius, stale >60s exclusion/pruning, race invariant) verification script (takes `BASE_URL`).
- `scripts/test-dispatch.js` — Dispatch worker verification script (takes `BASE_URL`): nearest rider, offline/out-of-radius exclusion, 30s offer timeout rotation, late-arriving rider, 16 parallel `READY` orders capacity/single-offer invariant, and local >1h dispatch cutoff check.
- `scripts/test-accept.js` — Offer acceptance verification script (takes `BASE_URL`): happy path through `DELIVERED`, 10 parallel idempotent accepts, auth/role/ownership rejections, late accept (overdue `PENDING` + real 30s timeout), accept-vs-cancel races, 20 parallel orders across 6 riders accepting concurrently, and freed slot letting a waiting order be offered.
- `src/modules/tracking/` — `eta.js` (pure ETA calculation: constants in one place, haversine × 1.3 at 20 km/h, 15m prep / 5m assignment wait, stage logic), `tracking.pubsub.js` (best-effort post-commit `publishOrderChanged` on `order:<id>:events` with 1s timeout; single shared dedicated Redis subscriber with refcounted `order:*:events` + `rider:*:location` channels and explicit resubscribe before reconnect re-reads), `tracking.service.js` (reuses `getOrderForTracking` access rules, subscribe-before-read for both order and rider channels, serialized per-stream DB re-reads, zero DB queries on pings, 60s stale timer cleared by next ping, 15s heartbeat, terminal `status` → `eta(null)` → `end` + close, `closeTrackingStreams()`), and `tracking.routes.js` (`GET /api/orders/:id/track` with `Bearer` or route-local `?access_token=`).
- `scripts/test-eta.js` — Pure unit tests for ETA formulas, stages, unknown/stale fallback, and terminal statuses.
- `scripts/test-tracking.js` — SSE tracking verification script (takes `BASE_URL`): auth/validation JSON errors, header & query token auth (`X-Accel-Buffering` checked on local targets only), snapshot with `rider_location` & `eta`, full lifecycle with live location/ETA drop/`PICKED_UP` retarget/other-rider isolation/nothing after `DELIVERED`, cancellation with refund, already-finished orders, two subscribers on one order, two orders on one rider, and 60s stale/recovery.
- `src/modules/support/` — M7 grounded AI support: `delayReasons.js` (pure classifier with injected `now`, thresholds reusing `eta.js` values), `templates.js` (fact-grounded fallback answers), `tools.js` (`getOrderStatus`, `getOrderTimeline`, `getRiderEta`, `getDelayReason` with per-call access checks and Redis-down resilience), `answerGuard.js` (rejects empty, >800-char, or contradicting current-status claims while allowing history/negations/future phrasing), `geminiAgent.js` (official `@google/genai` manual tool-calling loop, parameterless tools, preserves `thoughtSignature`/`call.id`, no sampling params, max 3 tool rounds, 6s total timeout, safe fallback logging without key/question), `support.schemas.js`, `support.service.js` (`askSupport` access check → server facts/delay → Gemini with template fallback, bulk `listDelayedOrders` with batch Redis read), and `support.routes.js` (`POST /api/support/ask`, admin-only `GET /api/support/delays`).
- `scripts/test-support.js` — Unit + API + smoke tests for delay reason boundaries, grounded templates, output guard, fake Gemini client (SDK contract, all fallbacks, 403-before-model, prompt injection), tool access checks, auth/validation/ownership, missing `order_id`, full lifecycle, cancelled/delivered orders, admin-only `/delays`, and one real Gemini smoke test.
- `src/modules/docs/` — OpenAPI 3.0.3 specification and Swagger UI routes: `openapi.js` (pure JS object covering all 15 mounted API endpoints, relative server URL `/`, Bearer & `?access_token=` auth, `Idempotency-Key`, `X-Signature` HMAC format, SSE event payloads, conditional `/api/eval/actors` note, no DB/Redis/secret imports) and `docs.routes.js` (serves `/docs` with trailing-slash redirect for asset resolution and `/openapi.json` without auth).
- `scripts/test-docs.js` — OpenAPI docs verification script (takes `BASE_URL`): verifies `/docs`, `/docs/swagger-ui-init.js`, `/docs/swagger-ui.css`, and `/openapi.json` load without auth, validates OpenAPI 3 structure and `$ref`s, checks exact route/method parity against `src/app.js` and `*.routes.js`, checks contract details, and verifies no real secret literals appear.
- `scripts/simulate.js` — G2 load/concurrency simulator (`npm run simulate`, env: `BASE_URL`, `PAYMENT_WEBHOOK_SECRET`, `ORDERS=200`, `RIDERS=100`, `DURATION_SECONDS=120`, `MAX_RUNTIME_SECONDS=420`): public API only (eval hook for actors), moving riders (5s pings, 2s offer polls, pickup/deliver delays), bounded concurrency, request timeouts, 10s progress lines, 60s stall abort, guaranteed report on all exit paths including Ctrl+C, verifies zero double accepts/multi-rider orders/capacity breaches/5xx.
- `scripts/test-ratelimit.js` — Rate limit verification script (takes `BASE_URL`, requires `JWT_SECRET`, expects all three limits set to `5`): verifies header countdown, `429 RATE_LIMITED` + `Retry-After`, separate route/user counters, 401/403 bypass on `/support/ask`, `X-Forwarded-For` ignored, invalid `CF-Connecting-IP` fallback, and unlimited routes have no rate limit headers.

## 4. Decisions and Reasons
- **`GET /ping` never touches DB or Redis:** Safe for Render health checks / uptime pings so Neon can scale to zero.
- **No idle database polling:** `pg.Pool` is lazy (`idleTimeoutMillis: 15000`, `connectionTimeoutMillis: 10000`), `ioredis` uses `lazyConnect: true`, and there are no `setInterval`/keepalive DB timers.
- **Single error envelope:** All non-2xx responses (including `400`, `401`, `403`, `404`, `409`, `500`, and `503 /health`) return `{ error: { code, message, details } }`.
- **Single process on Render free:** API binds `0.0.0.0:$PORT`; BullMQ worker uses a dedicated Redis connection with `maxRetriesPerRequest: null` and capped retry backoff; `SIGTERM` shuts down HTTP → worker → Postgres/Redis with a 10s force-exit timeout.
- **Deploy-safe migrations:** `src/db/migrate.js` skips Postgres when no `.sql` files exist, uses `pg_advisory_xact_lock` (compatible with Neon direct and pooled URLs), and runs each file in a transaction tracked in `schema_migrations`.
- **Auth & security:** `HS256`-pinned JWTs (`sub`, `role`, `email`, plus `rider_id`/`restaurant_id`), public registration restricted to `customer`/`restaurant`/`rider`, unified `401 INVALID_CREDENTIALS` on login, seed passwords read strictly from env.
- **Money & enums in SQL:** `NUMERIC(12, 2)` for currency; `TEXT` + `CHECK` constraints instead of Postgres `ENUM`s for easier migrations.
- **Batch eval actor creation:** Pre-generated UUIDs + `unnest(...)` batch inserts in one transaction, single bcrypt hash per batch; Redis GEO populated only after `COMMIT`.
- **Post-commit best-effort dispatch enqueue:** On `READY`, `queue.js` adds `{ orderId }` (`jobId = dispatch-<orderId>-<uuid>`, `removeOnComplete: true`, `removeOnFail: true`) strictly after `COMMIT` with a 2s timeout and `enableOfflineQueue: false` so Redis outages never roll back or hang the HTTP request; failed enqueues/timers trigger recovery.
- **Dispatch offering, 30s timeout & 1h cutoff:** `dispatchOrder()` runs inside one Postgres transaction (`FOR UPDATE OF o`), expires overdue `PENDING` offers first, queries `findNearbyOnlineRiders` (5 km), skips riders in a 10s cooldown after an expired offer for that order, ranks fewest offers then nearest, and locks each candidate (`FOR UPDATE SKIP LOCKED`) before counting unexpired `PENDING` offers in a separate statement (`active_load + pending < capacity`). Offers expire after DB `NOW() + 30s` via delayed `offer-timeout` jobs (`moveToDelayed` + `DelayedError` if early). Retries run every 5s (30s after 5 min) with at most one `retry-<orderId>` job per order, stopping completely for orders `READY` > 1 hour. Startup and failure-triggered recovery sweeps repeat every 30s only while non-expired waiting work exists (zero idle Postgres queries).
- **Safe offer acceptance & global lock ordering:** `dispatchOrder()`, `acceptOffer()`, and `transitionOrderStatus()` all lock rows in the order `orders → offers → riders` (preventing deadlocks). `acceptOffer()` returns `404 OFFER_NOT_FOUND` for missing or other riders' offers, returns the same `200` idempotently if already `ACCEPTED` by this rider, checks offer expiry against `clock_timestamp()` after holding all three locks (so late accepts fail with `409 OFFER_EXPIRED` even before the timeout job runs), keeps `orders.status = READY`, increments `active_load`, and relies on terminal `DELIVERED`/`CANCELLED` transitions under `FOR UPDATE` to release the slot exactly once.
- **Payment webhook raw body & replay behavior:** `/api/payments` mounts before `express.json()` and uses `express.raw({ type: '*/*' })` to verify constant-time `HMAC-SHA256(secret, "<t>.<raw body>")` (300s window; `503` if secret unset). Duplicate `event_id` replays return `409 DUPLICATE_EVENT` with no changes; `AMOUNT_MISMATCH` (`400`) rolls back so retries succeed.
- **Race-free rider locations & fail-fast Redis:** `src/db/redis.js` uses `enableOfflineQueue: false`, `connectTimeout: 2000`, `maxRetriesPerRequest: 1`, single-flight `ensureRedisConnected()`, and a 2s operation timeout so outages return `503 LOCATION_STORE_UNAVAILABLE` immediately instead of hanging. `setRiderLocations()` uses atomic `MULTI/EXEC` (one round trip) and `findNearbyOnlineRiders()` uses an atomic Redis Lua script (`GEOSEARCH` + `EXISTS rider:seen:<id>` + batched `ZREM`) so stale pruning can never delete a rider who just pinged again.
- **Per-route fail-open rate limiting:** `src/shared/rateLimit.js` applies a fixed 60s atomic Lua counter (`INCR`, `PEXPIRE` if no TTL, return `{ count, pttl }`) under `ratelimit:<route>:<ip or userId>` to `POST /api/auth/login` (100/min/IP), `POST /api/auth/register` (60/min/IP), and `POST /api/support/ask` (60/min/user ID after `authenticate`/`requireRole`), before body validation. Uses `CF-Connecting-IP` when valid (`net.isIP`), else `req.ip` (no `trust proxy`, never reads `X-Forwarded-For`). Fails open after a 500ms timeout covering both connect and script execution, logging a warning with no IPs, user IDs, or secrets. Sets `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`, and on `429 RATE_LIMITED` sets `Retry-After` and `details.retryAfterSeconds`.

## 5. Database (`001_initial_schema.sql`, `002_add_order_items.sql` — migrations run)
- `users` — `id` (UUID PK), `email` (UNIQUE), `password_hash`, `name`, `role` (`CHECK` in `customer|restaurant|rider|admin`), timestamps.
- `riders` — `id` (UUID PK), `user_id` (UNIQUE FK→`users` CASCADE), `capacity` (`> 0`), `active_load` (`CHECK 0 <= active_load <= capacity`), partial index `idx_riders_available`.
- `restaurants` — `id` (UUID PK), `user_id` (UNIQUE FK→`users` CASCADE), `name`, `lat`/`lng` (`CHECK` valid bounds).
- `orders` — FKs `customer_id`→`users`, `restaurant_id`→`restaurants`, `rider_id` (nullable)→`riders` (all RESTRICT); `status` (`PLACED|ACCEPTED|READY|PICKED_UP|DELIVERED|CANCELLED`), `total` (`NUMERIC(12,2) >= 0`), `payment_status` (`PENDING|SUCCEEDED|FAILED|REFUNDED`), `items` (`JSONB NOT NULL DEFAULT '[]'::jsonb`, array `CHECK` via `002`), `delivery_lat`/`delivery_lng` bounds, lifecycle timestamps; 4 indexes.
- `idempotency_keys` — FK `user_id`→`users` CASCADE, `UNIQUE (user_id, key)`, `request_hash`, `status_code`/`response_body` paired `CHECK` (both null or both set), `created_at` index.
- `offers` — FKs `order_id`→`orders` & `rider_id`→`riders` (CASCADE), `status` (`PENDING|ACCEPTED|REJECTED|EXPIRED`), `expires_at`, `responded_at`; **partial unique indexes**: one `PENDING` offer per order, one `ACCEPTED` offer per order; rider-pending, expires-at, and `order_id` indexes.
- `payment_events` — `event_id` (UNIQUE), FK `order_id`→`orders` RESTRICT, `event_type`, `amount` (`NUMERIC(12,2) >= 0`), `payload` (JSONB), `order_id` index.
- `order_events` — FK `order_id`→`orders` CASCADE, `from_status` (nullable `CHECK`), `to_status` (`CHECK`), `actor_id` (nullable FK→`users` SET NULL), `actor_role` (`CHECK` includes `system`), `metadata` (JSONB); `(order_id, created_at)` and partial `actor_id` indexes.

## 6. Endpoints
| Method | Path | Auth | Status |
|---|---|---|---|
| GET | `/ping` | None | verified live (no DB/Redis) |
| GET | `/docs` | None | verified live (`test-docs.js` 5/5, commit `0a90978`) |
| GET | `/openapi.json` | None | verified live (`test-docs.js` 5/5, commit `0a90978`) |
| GET | `/health` | None | verified live (checks Postgres + Redis) |
| POST | `/api/auth/register` | None (rejects `admin`; 60/min/IP) | verified live (rate limit tested locally) |
| POST | `/api/auth/login` | None (100/min/IP) | verified live (rate limit tested locally) |
| POST | `/api/eval/actors` | None (only if `ENABLE_EVAL_HOOKS=true`) | verified live (`201`) |
| POST | `/api/orders` | Bearer JWT (`customer`) + `Idempotency-Key` | verified live |
| GET | `/api/orders/:id` | Bearer JWT (owner customer, restaurant, assigned rider, or `admin`) | verified live |
| POST | `/api/orders/:id/status` | Bearer JWT (role/owner per transition, or `admin`) | verified live |
| POST | `/api/payments/webhook` | `X-Signature` HMAC-SHA256 (no JWT; replay returns `409`) | verified live |
| GET | `/api/riders/:id/offers` | Bearer JWT (`rider` own `:id` or `admin`) | verified live |
| POST | `/api/riders/:id/location` | Bearer JWT (`rider` own `:id` only) | verified live |
| POST | `/api/riders/:id/offers/:offerId/accept` | Bearer JWT (`rider` own `:id` only) | verified live |
| GET | `/api/orders/:id/track` | Bearer JWT or `?access_token=` (same access rules as `GET /api/orders/:id`) | verified live |

| POST | `/api/support/ask` | Bearer JWT (`customer` or `admin`; 60/min/user) | verified live (`test-support.js` 18/18 on Render, commit `6dd2455`; rate limit tested locally) |
| GET | `/api/support/delays` | Bearer JWT (`admin` only) | verified live (`test-support.js` 18/18 on Render, commit `6dd2455`) |

## 7. Feature Status
Allowed values: `not started`, `written`, `tested locally`, `verified live`.

| Item | Description | Status |
|---|---|---|
| M1 | Auth, roles, validation, single error format | verified live |
| M2 | Order state machine & idempotent creation | verified live |
| M3 | Rider locations (`POST /api/riders/:id/location`, atomic Redis store & nearby query) | verified live |
| M4 | Async dispatch worker, 30s offers, safe accept | verified live |
| M5 | Realtime tracking (SSE status, heartbeats, live rider location & ETA) | verified live |
| M6 | Signed, idempotent payment webhook (replay returns `409 DUPLICATE_EVENT`) | verified live |
| M7 | Grounded AI support (`POST /api/support/ask` with `@google/genai` tool-calling + template fallback) & delay classification (`GET /api/support/delays`) | verified live (`test-support.js` 18/18 on Render, commit `6dd2455`) |
| Docs | OpenAPI 3.0.3 spec (`/openapi.json`) & Swagger UI (`/docs`) | verified live (`scripts/test-docs.js` 5/5, commit `0a90978`) |
| G1 | Integration tests for dispatch races (`scripts/test-dispatch.js`, `scripts/test-accept.js`; `test-accept.js` passed live, `test-dispatch.js` tested locally) | tested locally |
| G2 | Simulator script (`scripts/simulate.js`, `npm run simulate`; 200 orders/100 riders default) | verified live (commit `237a57d`; Render `ORDERS=300 RIDERS=100 DURATION_SECONDS=120`, run `0ef23719`: 300/300 delivered, 0 double assignments, 0 capacity breaches, 0 5xx, READY-to-offer p50 `1082ms` / p95 `2050ms`, READY-to-accept p95 `2246ms`) |
| Bonus | Rate limiting (`POST /api/auth/login`, `POST /api/auth/register`, `POST /api/support/ask`) | tested locally |
| Bonus | Batching (2 orders/route), surge-aware dispatch | not started |

## 8. Environment Variable Names Only
- `NODE_ENV`, `HOST`, `PORT`
- `DATABASE_URL`, `REDIS_URL`
- `JWT_SECRET`, `JWT_EXPIRES_IN`
- `PAYMENT_WEBHOOK_SECRET`
- `ENABLE_EVAL_HOOKS`
- `RATE_LIMIT_ENABLED`, `RATE_LIMIT_LOGIN_PER_MIN`, `RATE_LIMIT_REGISTER_PER_MIN`, `RATE_LIMIT_SUPPORT_PER_MIN`
- `GEMINI_API_KEY` (optional), `GEMINI_MODEL` (optional, default `gemini-3.5-flash-lite`)
- `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD`, `SEED_DEMO_PASSWORD`

## 9. Known Issues and Risks
- **`PAYMENT_WEBHOOK_SECRET` is optional in `env.js`:** Server boots without it, returning `503 WEBHOOK_SECRET_NOT_CONFIGURED` on webhook calls until set (`BRIEF.md` requires setting it to the eval test secret on deployment).
- **Eval actors partial-failure gap:** `eval.service.js` writes Redis GEO after Postgres `COMMIT`; a Redis error leaves DB actors committed with no geo entry.
- **All eval actors share identical coords:** `eval.service.js` places all created riders and restaurants at exact `near.{lat,lng}`.
- **Unauthenticated eval hook:** `POST /api/eval/actors` has no auth when `ENABLE_EVAL_HOOKS=true`; must be disabled outside evaluation.
- **Lazy `riders:geo` pruning:** Expired `rider:seen:<id>` members are atomically excluded and pruned from `riders:geo` during `findNearbyOnlineRiders()`, but remain in `riders:geo` until a nearby query covers their area or they ping again.
- **Redis reconnect behavior on `/health`:** Shared `redis` uses `lazyConnect: true`, `enableOfflineQueue: false`, and `ensureRedisConnected()`; during reconnects `checkRedis()` fails fast instead of hanging and recovers once `ioredis` background retries reach `ready`.
- **Migrations run in transactions:** `migrate.js` cannot run non-transactional DDL (`CREATE INDEX CONCURRENTLY`), and runs on every boot once `.sql` files exist.
- **`NUMERIC(12,2)` returned as string by `pg`:** Serialize `total`/`amount` explicitly when building order/payment responses (`BRIEF.md` expects order JSON to include `id`, `status`, `total`).
- **No `updated_at` trigger:** Queries must explicitly set `updated_at = NOW()`.
- **Default `pg.Pool` size & sequential DB round-trips (local RTT only; not reproduced on Render):** `src/db/postgres.js` omits `max` (defaults to `10` connections shared by API + BullMQ worker `concurrency: 5`). In local runs against remote Neon Singapore, `GET /api/riders/:id/offers`, `dispatchOrder()`, and `acceptOffer()` saturated the pool (`READY-to-offer` p50 `19.4s`, 74 unassigned at drain timeout). That backlog did not reproduce in-region on Render (run `0ef23719`: 300/300 delivered, `READY-to-offer` p50 `1082ms` / p95 `2050ms`, `READY-to-accept` p95 `2246ms`), so no dispatch change was made.
- **No automated test runner wiring:** `package.json` `"test"` script exits 1 and `"main"` is still `"index.js"` (`scripts/test-orders.js`, `scripts/test-status.js`, `scripts/test-payments.js`, `scripts/test-locations.js`, `scripts/test-dispatch.js`, `scripts/test-accept.js`, `scripts/test-eta.js`, `scripts/test-tracking.js`, `scripts/test-support.js`, `scripts/test-docs.js`, `scripts/test-ratelimit.js`, and `scripts/simulate.js` exist for manual/CI runs against a running server). `README.md` is written and verified locally.
- **Rate limiting trade-offs:** fixed 60s window allows ~2× burst across a window boundary; fails open when Redis is unavailable (>500ms or error); `CF-Connecting-IP` is safe only behind a proxy that sets that header; generous defaults only slightly slow password guessing.
- **Startup bcrypt cost:** `auth.service.js` runs `bcrypt.hashSync` once at module load for `DUMMY_PASSWORD_HASH`.
- **Dispatch worker persistent connection:** Uses a dedicated Redis blocking connection on the free tier; recovery sweeps run only while orders (`READY` ≤ 1 hour, no rider) or `PENDING` offers exist.

## 10. Next Task
Deploy rate limiting changes, verify live (including `/docs`, `/openapi.json`, and `X-RateLimit-*` headers), and run final submission checks.
