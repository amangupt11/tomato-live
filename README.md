# Tomato Live — order dispatch and live tracking backend

Backend for a food delivery city doing 50,000 orders a day: orders with a strict state machine,
signed payment webhooks, rider location ingestion, queue-driven dispatch that never double-assigns,
live tracking over SSE, and an AI support endpoint grounded in real order data.

- **Live API:** `https://<your-service>.onrender.com` (docs at `/docs`)
- **Stack:** Node.js 22, TypeScript, Express 5, Zod, PostgreSQL (Neon), Redis (Render Key Value), BullMQ, SSE, JWT, Gemini
- **Architecture:** see [ARCHITECTURE.md](ARCHITECTURE.md) *(added on Day 4)*

## Feature status

| # | Requirement | Status |
|---|---|---|
| M1 | Auth and roles (JWT: customer, restaurant, rider, admin), validation, one error format | ✅ Done |
| M2 | Order state machine + idempotent order creation | ✅ Done |
| M3 | Rider locations in Redis GEO, offline after 60 s | ✅ Done |
| M4 | Queue-driven dispatch, 30 s offers, no double assignment | ✅ Done |
| M5 | Live tracking (SSE) with ETA | ⏳ Day 3 |
| M6 | Signed payment webhook | ⏳ Day 3 (tests mark orders paid directly for now) |
| M7 | AI support with tool calls | ⏳ Day 3 |
| G1 | Integration tests for dispatch races | ✅ Done (incl. 100 riders × 300 orders run) |
| G2 | Simulator: 200 orders, 100 moving riders | ⏳ Day 3 |
| Bonus | Rate limiting | ✅ Done |
| Bonus | Batching 2 orders per rider, surge-aware assignment | ⏳ Day 4 |

## Run locally

Needs Node.js 22+, PostgreSQL 14+ and Redis 6.2+ (Redis must use `maxmemory-policy noeviction` for BullMQ).

```bash
npm install
cp .env.example .env          # then fill DATABASE_URL, REDIS_URL, JWT_SECRET
npm run build
npm start                     # runs migrations, seeds demo accounts, starts on :3000
# or, for development with auto-reload:
npm run dev
```

Open `http://localhost:3000/docs` for the interactive API docs.

## Tests

```bash
npm test
```

Tests use a separate database (`tomato_test`) that is wiped on every run. Point them elsewhere with
`TEST_DATABASE_URL` and `TEST_REDIS_URL`. CI (GitHub Actions) runs typecheck, tests and build on every push.

## Test logins

Created on startup when `SEED_DEMO=true`. Password for all: `Tomato@12345` (set `DEMO_PASSWORD` to change it).

| Role | Email |
|---|---|
| Admin | admin@tomato.live |
| Customer | customer@tomato.live |
| Restaurant | restaurant@tomato.live |
| Rider | rider@tomato.live |

```bash
curl -X POST $BASE/api/auth/login -H 'Content-Type: application/json' \
  -d '{"email":"customer@tomato.live","password":"Tomato@12345"}'
```

For load tests, `POST /api/eval/actors` creates many actors with tokens (enabled by `EVAL_ENABLED=true`).

## API summary

| Method | Path | Who | Notes |
|---|---|---|---|
| POST | `/api/auth/login` | anyone | returns a JWT |
| POST | `/api/auth/register` | anyone | creates a customer |
| GET | `/api/auth/me` | any role | |
| POST | `/api/orders` | customer | **requires `Idempotency-Key` header** |
| GET | `/api/orders` | any role | my orders (admin: all) |
| GET | `/api/orders/:id` | participants, admin | includes `timeline` |
| POST | `/api/orders/:id/status` | see rules | body `{"status": "...", "reason"?: "..."}` |
| POST | `/api/riders/:id/location` | that rider | `{"lat","lng"}` every ~5 s; Redis only |
| GET | `/api/riders/:id` | that rider, admin | online/offline, last ping, location, load |
| GET | `/api/riders/:id/offers` | that rider, admin | `{"offers":[{"offer_id","order_id",...}]}` |
| POST | `/api/riders/:id/offers/:offerId/accept` | that rider | atomic; late accept → `409 OFFER_EXPIRED` |
| POST | `/api/riders/:id/offers/:offerId/reject` | that rider | order moves to the next rider at once |
| POST | `/api/eval/actors` | test hook | only when `EVAL_ENABLED=true` |
| GET | `/health` | anyone | liveness, no DB access (safe for uptime pings) |
| GET | `/health/ready` | anyone | checks Postgres and Redis |

### Error format (every error)

```json
{ "error": { "code": "INVALID_TRANSITION", "message": "Cannot move order from PLACED to DELIVERED",
             "details": { "from": "PLACED", "to": "DELIVERED", "allowed_next": ["ACCEPTED", "CANCELLED"] },
             "request_id": "6d0c..." } }
```

### Order rules

`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`

- **ACCEPTED**: restaurant (or admin), only after payment succeeded, otherwise `409 PAYMENT_PENDING`.
- **READY**: restaurant (or admin). Triggers dispatch.
- **PICKED_UP / DELIVERED**: the assigned rider (or admin).
- **Cancel**: customer while PLACED; restaurant while PLACED or ACCEPTED; admin any time before pickup.
  A paid order that is cancelled becomes `payment_status: REFUND_PENDING`.
- Anything else: `409 INVALID_TRANSITION`.

### Order creation body

The brief does not fix this body, so common spellings are accepted (snake_case/camelCase,
`qty`/`quantity`, `price`/`unit_price`, `delivery`/`dropoff`, `total`/`amount`). Canonical form:

```json
{ "restaurant_id": "uuid", "items": [{ "name": "Dosa", "price": 120, "qty": 2 }], "delivery": { "lat": 12.97, "lng": 77.59 } }
```

The server computes `total` from items. `total` from the client is used only when no items are sent.
If `delivery` is missing, the customer's saved location is used.

## How dispatch works

1. Restaurant sets **READY** → the request only commits the status and puts a `dispatch` job on the BullMQ queue.
2. The worker runs `GEOSEARCH` in Redis around the pickup point (**5 km, then 10 km**), drops riders silent for
   **60 s**, and offers the order to the **nearest rider with a free slot** (load + open offers < capacity).
   Nobody free → `NO_RIDER_AVAILABLE` in the timeline and a retry every 10 s.
3. The offer lives **30 s**. A delayed `offer-timeout` job then expires it and dispatches to the next rider
   (riders who rejected or let it expire are skipped for 2 minutes).
4. **Accept** is one transaction with locks in a fixed order (order → offer → rider) and conditional writes:
   offer still PENDING and not expired, order READY and unassigned, `active_orders < capacity`.

**How double assignment is prevented** — four layers: the order row lock; conditional `UPDATE ... WHERE`;
unique indexes (one PENDING and one ACCEPTED offer per order); `CHECK (active_orders <= capacity)`.

**Rider accepts after the timeout** → `409 OFFER_EXPIRED`, nothing is assigned, the order has already moved on.
The database time (`expires_at > now()`) decides, not the timer, so a slow timer can never let a late accept through.

**If Redis loses its data** (free plan has no persistence) → a marker key disappears, and the reconciler rebuilds
the queue from Postgres (READY orders without a rider, open offers). Postgres is the source of truth.

## Decisions taken where the brief is open

1. A payment webhook marks the order **PAID**; the restaurant still accepts it (it cannot accept before payment).
2. Webhook with a timestamp older than 5 minutes → rejected (400). Same event id sent again with a valid
   signature → `200`, processed only once.
3. Order body is accepted in several spellings (above).
4. Dispatch radius 5 km, widened to 10 km; retry every 10 s when nobody is free (all configurable).
5. Extra endpoints beyond the contract: offer **reject** and **rider status**.
6. After assignment the order stays `READY` (with `rider_id` set) until the rider picks it up.

## AI usage log

| Date | Tool | What it was used for | What I checked myself |
|---|---|---|---|
| 23 Dec | Claude | Requirement breakdown, free-tier research (Render, Neon, Upstash), stack choice | Read official pricing/limits pages |
| 23 Dec | Claude | Day 1 code: config, schema, auth, state machine, idempotency, eval hook, rate limit, tests | Ran all tests locally; broke idempotency and the row lock on purpose to confirm tests catch it |
| 23 Dec | Claude | Day 2 code: location store, BullMQ dispatch, offers, timeouts, reconciler, race tests | 44 tests incl. 100 riders × 300 orders; removed each safety check on purpose to confirm a test fails; ran the real server with 30 s timers and wiped Redis to verify recovery |
