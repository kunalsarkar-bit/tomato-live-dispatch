# Tomato Live — Order Dispatch & Live Tracking Backend

City-scale food delivery dispatch, geospatial rider location ingestion, real-time SSE tracking with dynamic ETA, HMAC-signed payment webhooks, and tool-grounded AI customer support built with **Node.js 22**, **TypeScript**, **Express**, **SQLite WAL**, and **Redis GEO** (optional).

## Architecture Overview

```
HTTP API (Express + Zod + JWT RBAC)
  ├── Order Service ──▶ SQLite WAL (orders, idempotency_records, order_events)
  │                        └── atomic READY commit ──▶ DispatchQueue (dispatch_jobs)
  ├── Payment Webhook ──▶ Raw-body HMAC-SHA256 + payment_events deduplication
  ├── Location Ingestion ──▶ ILocationStore (Redis GEO+Lua or Spatial Grid + coalesced DB flush)
  ├── Async Dispatch Worker ──▶ Surge + Route Batching + 30s Offer Creation/Timeout Failover
  ├── Realtime TrackingHub ──▶ SSE (/api/orders/:id/track) + Haversine Dynamic ETA
  └── AI Support Service ──▶ Read-only Tool Calls + DelayPolicy + Gemini/Deterministic Router
```

### Mandatory Requirements Implemented
- **M1 Auth & Roles:** HS256 JWT authentication across `customer`, `restaurant`, `rider`, and `admin`, Zod input validation, and one consistent JSON error envelope (`{ error: { code, message, details?, request_id } }`).
- **M2 Order State Machine & Idempotency:** Strict transitions (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` + role-scoped `CANCELLED`), atomic `Idempotency-Key` SHA-256 request fingerprinting with `409 IDEMPOTENCY_CONFLICT` on mismatched payloads, and `409 PAYMENT_REQUIRED` before payment succeeds.
- **M3 Rider Locations:** High-frequency location pings (`POST /api/riders/:id/location`) stored in an O(1) spatial grid (or Redis GEO + server-`TIME` ZSET Lua scripts when `REDIS_URL` is configured) with coalesced SQLite batch persistence and automatic 60-second silent-rider offline detection.
- **M4 Async Dispatch & Concurrency Safety:** Asynchronous queue worker (`DispatchQueue` + `DispatchService`, never inside HTTP handlers) offers `READY` orders to the nearest eligible rider for 30 seconds, automatically moving to the next rider on expiry/rejection. Double assignment and capacity breaches are impossible under parallel load.
- **M5 Live Tracking & Dynamic ETA:** Authenticated SSE stream at `GET /api/orders/:id/track` (`Cache-Control: no-store, no-transform`, `X-Accel-Buffering: no`, `15s` `:keep-alive`) emitting `snapshot`, `status_updated`, `rider_assigned`, and `location` events with live Haversine ETA.
- **M6 Signed Payment Webhooks:** `POST /api/payments/webhook` verifies raw-body HMAC-SHA256 `X-Signature: t=<unix>,v1=<hex>` with `±300s` replay protection, `whsec_aiopen_r2_test` default secret, and durable `payment_events` deduplication.
- **M7 Grounded AI Support:** `POST /api/support/ask` executes real read-only tools (`get_order_progress`, `get_rider_telemetry`, `get_dispatch_attempts`, `diagnose_delay`), never invents statuses, enforces ownership (`404` anti-enumeration), and classifies delay reasons (`GET /api/admin/orders/:id/delay` for ops).

### Bonus Features Implemented
1. **Route Batching (up to 2 orders per rider):** When a rider has `capacity >= 2` and 1 active order on a compatible pickup/dropoff route (`<= 1.5km` pickup separation, `<= 3km` detour), compatible second orders are batched with a shared `batch_id`.
2. **Surge-Aware Assignment:** Computes real-time demand/supply surge multiplier (`waiting_ready_orders / free_rider_slots`), dynamically expands search radii under surge, and surfaces live metrics at `GET /api/ops/metrics`.
3. **Sliding-Window Rate Limiting:** Per-customer limiter on `POST /api/support/ask` plus configurable global limiter returning `429 RATE_LIMITED` with `Retry-After` and `X-RateLimit-*` headers.

---

## Walkthrough Answers (Concurrency, Timeouts & Scaling)

1. **How double assignment and capacity breaches are prevented:**
   - `delivery_assignments` enforces `UNIQUE(order_id) WHERE ended_at IS NULL` and `delivery_offers` enforces `UNIQUE(order_id) WHERE status = 'PENDING'`.
   - `acceptOffer` runs inside a serialized `BEGIN IMMEDIATE` transaction that atomically verifies `now < expires_at`, `offer.status = 'PENDING'`, `order.rider_id IS NULL`, and `active_orders_count < capacity`, and executes conditional updates checking `changes === 1`.
   - During candidate selection, soft pending-offer reservation (`active_orders_count + pending_offers < capacity`) prevents concurrent orders from piling onto a single rider.
2. **What happens when a rider accepts after the 30-second timeout:**
   - Even if the background sweep hasn't run yet, `acceptOffer` checks `Date.now() >= offer.expires_at` inside the transaction, marks the offer `EXPIRED`, records `LATE_ACCEPT_REJECTED`, triggers immediate re-dispatch excluding that rider, and rejects the request with `410 OFFER_EXPIRED`.
3. **How location writes scale:**
   - Incoming 5s GPS pings write directly to the hot spatial store (O(1) spatial grid cell map in memory or Redis `GEOADD` + `ZADD` Lua pipeline) in sub-millisecond time without blocking on disk/DB locks.
   - Durable SQLite snapshots are coalesced into a dirty set and batch-flushed periodically in one transaction.

---

## Quick Start

```bash
npm install
npm run typecheck
npm run build
npm start
```

OpenAPI docs & interactive Swagger UI:
- `GET /docs`
- `GET /openapi.json`

### Running Tests (G1) & Moving-Rider Simulator (G2)

```bash
# Run full integration & concurrency race test suite
npm test

# Run moving-rider simulator (default: 100 riders, 200 orders)
npm run simulate

# Run 300-order stress simulation
npm run simulate -- --riders=100 --orders=300
```

---

## Required API & Test Hook Contract

- `POST /api/eval/actors` *(enabled via `ENABLE_EVAL_HOOKS=true`)*
- `POST /api/orders` *(requires `Idempotency-Key` header)*
- `GET /api/orders/:id`
- `POST /api/orders/:id/status`
- `GET /api/orders/:id/track` *(SSE)*
- `POST /api/riders/:id/location`
- `GET /api/riders/:id/offers`
- `POST /api/riders/:id/offers/:offerId/accept`
- `POST /api/payments/webhook` *(`X-Signature: t=<unix>,v1=<hex>`, secret `whsec_aiopen_r2_test`)*
- `POST /api/support/ask`
- `GET /docs`

### Environment Variables

See [.env.example](.env.example). Key variables:
- `PORT` (default `3000`)
- `JWT_SECRET`
- `PAYMENT_WEBHOOK_SECRET` (default `whsec_aiopen_r2_test`)
- `ENABLE_EVAL_HOOKS` (`true` to enable `/api/eval/actors`)
- `REDIS_URL` (optional; enables `RedisGeoLocationStore`)
- `GEMINI_API_KEY` (optional; enables Gemini function-calling router for `/api/support/ask`)
