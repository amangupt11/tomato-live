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
| M3 | Rider locations in Redis GEO, offline after 60 s | 🟡 Store done; ping endpoint on Day 2 |
| M4 | Queue-driven dispatch, 30 s offers, no double assignment | ⏳ Day 2 |
| M5 | Live tracking (SSE) with ETA | ⏳ Day 3 |
| M6 | Signed payment webhook | ⏳ Day 3 (tests mark orders paid directly for now) |
| M7 | AI support with tool calls | ⏳ Day 3 |
| G1 | Integration tests for dispatch races | ⏳ Day 2 |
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

## Decisions taken where the brief is open

1. A payment webhook marks the order **PAID**; the restaurant still accepts it (it cannot accept before payment).
2. Webhook with a timestamp older than 5 minutes → rejected (400). Same event id sent again with a valid
   signature → `200`, processed only once.
3. Order body is accepted in several spellings (above).

## AI usage log

| Date | Tool | What it was used for | What I checked myself |
|---|---|---|---|
| 23 Dec | Claude | Requirement breakdown, free-tier research (Render, Neon, Upstash), stack choice | Read official pricing/limits pages |
| 23 Dec | Claude | Day 1 code: config, schema, auth, state machine, idempotency, eval hook, rate limit, tests | Ran all tests locally; broke idempotency and the row lock on purpose to confirm tests catch it |
