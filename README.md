# Tomato Live — order dispatch and live tracking backend

Backend for a food delivery city doing 50,000 orders a day: orders with a strict state machine,
signed payment webhooks, rider location ingestion, queue-driven dispatch that never double-assigns,
live tracking over SSE, and an AI support endpoint grounded in real order data.

- **Live API:** `https://<your-service>.onrender.com` (docs at `/docs`)
- **Stack:** Node.js 22, TypeScript, Express 5, Zod, PostgreSQL (Neon), Redis (Render Key Value), BullMQ, SSE, JWT, Gemini
- **Architecture:** see [ARCHITECTURE.md](ARCHITECTURE.md) (diagrams, data model, how double assignment is prevented, trade-offs)

## Feature status

| # | Requirement | Status |
|---|---|---|
| M1 | Auth and roles (JWT: customer, restaurant, rider, admin), validation, one error format | ✅ Done |
| M2 | Order state machine + idempotent order creation | ✅ Done |
| M3 | Rider locations in Redis GEO, offline after 60 s | ✅ Done |
| M4 | Queue-driven dispatch, 30 s offers, no double assignment | ✅ Done |
| M5 | Live tracking (SSE) with ETA | ✅ Done |
| M6 | Signed payment webhook | ✅ Done |
| M7 | AI support with tool calls + delay classification | ✅ Done |
| G1 | Integration tests for dispatch races | ✅ Done (incl. 100 riders × 300 orders run) |
| G2 | Simulator: 200 orders, 100 moving riders | ✅ Done (`npm run simulate`) |
| Bonus | Rate limiting | ✅ Done |
| Bonus | Batching 2 orders from the same restaurant on one trip | ✅ Done |
| Bonus | Surge-aware assignment (wide search, oldest first, honest ETA/promise) | ✅ Done |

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
| GET | `/api/orders/:id/track` | participants, admin | **SSE** live tracking; token via header or `?token=` |
| POST | `/api/payments/webhook` | payment provider | HMAC-signed (`X-Signature`) |
| POST | `/api/support/ask` | customer, admin | `{"order_id"?, "question"}` — AI answer grounded in real data |
| GET | `/api/support/delays` | admin | late orders with classified reason |
| GET | `/api/support/ai-status` | admin | Gemini model in use; `?probe=true` sends one test request |
| GET | `/api/restaurants` | any role | list restaurants (find a `restaurant_id`) |
| GET | `/api/restaurants/:id/surge` | any role | waiting orders vs free riders, extra minutes added |
| POST | `/api/admin/cleanup` | admin | cancel stale unfinished orders, repair rider loads (`dry_run` to count) |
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
An item sent **without a price** is charged a flat demo price of **100** (the brief defines no menu), and an order
with only `restaurant_id` gets one demo item at 100, so every order has a real `total` to pay.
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

## Batching and surge (bonus)

**Batching.** A rider already carrying an order (assigned, not yet picked up) from the same restaurant
(pickup within 0.5 km) whose drop is within 2 km of the new order's drop is preferred for the new order, as
long as they are at most 2 km further away than the nearest free rider. Capacity 2 still applies. The offer
shows `batched_with: [<order id>]`, and the timeline event records it.

**Surge.** Each dispatch run counts READY orders without a rider and online riders with a free slot within
10 km. If waiting orders ≥ 3 and outnumber free riders:
1. the worker searches the full 10 km at once (no time lost on the 5 km pass);
2. the queue serves the orders that became READY earliest first (BullMQ priority by ready time);
3. ETAs before assignment and the **promised time of new orders** include the expected extra wait
   (5–20 min), so customers are told the truth. See `GET /api/restaurants/:id/surge`.

**Retry slow-down.** With nobody free, retries wait 10 s, 20 s, 40 s, then 60 s, and stop after 2 hours
(`DISPATCH_STALLED`, listed in `/api/support/delays`). This keeps abandoned test orders from holding the
database awake.

## Live tracking (SSE)

`GET /api/orders/:id/track` streams `text/event-stream`. Events:

| Event | When | Data |
|---|---|---|
| `snapshot` | on connect | status, rider_id, rider_location, eta, promised_at, is_late |
| `payment` | payment confirmed | same as snapshot |
| `status` | every status change | same as snapshot |
| `rider_assigned` | a rider accepted | same as snapshot |
| `location` | every rider ping (~5 s) | lat, lng, speed, heading, **eta** |
| `end` | DELIVERED or CANCELLED | then the stream closes |

```bash
curl -N "$BASE/api/orders/<order_id>/track?token=<customer_jwt>"
```
```js
const es = new EventSource(`/api/orders/${id}/track?token=${jwt}`); // browsers cannot send headers, hence ?token=
es.addEventListener("location", (e) => console.log(JSON.parse(e.data).eta));
```

**ETA** = straight-line distance × 1.3 (road factor) at the rider's speed (clamped 10–40 km/h, 20 km/h if unknown).
Before pickup it is rider → restaurant → customer; after pickup rider → customer; before READY it adds the
remaining cooking time. No external map API, so it never hits a quota.

**How it scales:** a rider ping is written to Redis and published to `track:<orderId>` (Redis pub/sub) for each
order that rider carries — no Postgres. Each server keeps one Redis subscriber and fans events out to its SSE clients.

## Payments

`POST /api/payments/webhook`, header `X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.

- Signature checked over the **raw bytes**, constant-time compare → forged: `401 INVALID_SIGNATURE`.
- Timestamp older than 5 min → `400 SIGNATURE_EXPIRED` (stops replay of a captured request).
- Same event id again → `200 {"duplicate": true}`, processed **once** (event id is a primary key).
- `amount` must equal the order `total` → else `422 AMOUNT_MISMATCH`, nothing stored.
- Success → `payment_status: PAID`; only then can the restaurant accept. Paid after cancel → `REFUND_PENDING`.

```bash
BODY='{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"<id>","amount":240}}'
T=$(date +%s); SIG=$(printf '%s' "$T.$BODY" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" -hex | sed 's/^.* //')
curl -X POST $BASE/api/payments/webhook -H "X-Signature: t=$T,v1=$SIG" -H 'Content-Type: application/json' -d "$BODY"
```

## AI support

`POST /api/support/ask` with `{"order_id": "...", "question": "where is my order?"}` (order_id optional for customers).

- Gemini (`gemini-3.5-flash-lite` by default, free tier) gets **four tools with no arguments**, pre-bound to the one order the
  caller may see: `get_order_status`, `get_order_timeline`, `get_live_location_and_eta`, `get_delay_analysis`.
  The model cannot read other orders, even if the question asks it to.
- **Guardrails:** an answer is rejected if the model used no tool, or if it claims a status the order does not have
  (e.g. "has been delivered" while READY). Then a rule-based answer from the same data is returned (`source: "rules"`).
- The response always includes `facts` straight from the database (status, ETA, lateness, delay reason).
- No key, quota exhausted or timeout → rule-based answer, never an error.
- Model names change over time: if Google answers "model not found", the app asks Google which models the key can
  use, picks the best Flash model, and keeps using it. Check with `GET /api/support/ai-status?probe=true` (admin).

**Delay classification for ops** (`GET /api/support/delays`, admin): each order is split into phases (payment,
restaurant accept, kitchen, rider assignment, rider to restaurant, transit) with expected durations; the phase that
overran most gives the reason: `PAYMENT_PENDING`, `RESTAURANT_NOT_RESPONDING`, `KITCHEN_DELAY`, `NO_RIDER_AVAILABLE`,
`RIDERS_DECLINING`, `RIDER_ASSIGNMENT_SLOW`, `RIDER_OFFLINE`, `RIDER_DELAYED_TO_RESTAURANT`, `DELIVERY_IN_TRANSIT_SLOW`.
An order is **late** after its `promised_at` (set at order time: 15 min cooking + travel + 5 min buffer).

## Simulator

```bash
npm run simulate                                         # against http://localhost:3000
BASE_URL=https://<your-app>.onrender.com npm run simulate # against the deployment
```

Creates 100 riders and 200 orders through the real API (eval hook → place order → signed payment webhook →
restaurant accepts → READY), moves riders every 5 s, accepts offers (ignores 10% to exercise timeouts), picks up and
delivers, watches 5 orders over SSE, and prints a report. Settings via env vars (see the top of `scripts/simulate.ts`).

Local run (fast-forward: `PING_MS=1000 SPEED_KMH=200`): **200/200 delivered, 0 double assignments, 0 capacity
breaches, 0 server errors**.

## Operating the live demo

- After running the simulator against the live site, cancel leftover test orders:
  `POST /api/admin/cleanup` with `{"older_than_minutes": 0}` (admin token). Use `"dry_run": true` first to count.
- `GET /health` is for uptime pings (no database access). `GET /health/ready` checks Postgres and Redis.
- `GET /api/support/ai-status?probe=true` (admin) checks the Gemini key and model.

## Decisions taken where the brief is open

1. A payment webhook marks the order **PAID**; the restaurant still accepts it (it cannot accept before payment).
2. Webhook with a timestamp older than 5 minutes → rejected (400). Same event id sent again with a valid
   signature → `200`, processed only once.
3. Order body is accepted in several spellings (above).
4. Dispatch radius 5 km, widened to 10 km; retry every 10 s when nobody is free (all configurable).
5. Extra endpoints beyond the contract: offer **reject** and **rider status**.
6. After assignment the order stays `READY` (with `rider_id` set) until the rider picks it up.
7. Webhook `amount` must equal the order total.
8. "Late" = past `promised_at` (15 min cooking + travel at 20 km/h + 5 min buffer, fixed when the order is placed).
9. Support body `{"order_id"?, "question"}`; without order_id the customer's latest active order is used.
10. Batching and surge rules as described above; dispatch stops retrying after 2 hours.
11. Items without a price cost a demo price of 100; rate limits are generous (300 pings / 1200 requests per
    user per minute) so a fast load test is not mistaken for abuse; login stays at 20/min per IP.

## AI usage log

| Date | Tool | What it was used for | What I checked myself |
|---|---|---|---|
| 23 Dec | Claude | Requirement breakdown, free-tier research (Render, Neon, Upstash), stack choice | Read official pricing/limits pages |
| 23 Dec | Claude | Day 1 code: config, schema, auth, state machine, idempotency, eval hook, rate limit, tests | Ran all tests locally; broke idempotency and the row lock on purpose to confirm tests catch it |
| 23 Dec | Claude | Day 2 code: location store, BullMQ dispatch, offers, timeouts, reconciler, race tests | 44 tests incl. 100 riders × 300 orders; removed each safety check on purpose to confirm a test fails; ran the real server with 30 s timers and wiped Redis to verify recovery |
| 24 Dec | Claude | Day 3 code: payment webhook, SSE tracking + ETA, AI support (Gemini tools + guardrails), delay classifier, simulator | 70 tests (webhook forgery/replay/races, real SSE stream, fake-model guardrail tests); simulator 200/200 delivered locally; broke the replay window and de-duplication on purpose to confirm tests fail. Gemini itself could not be called from the build sandbox: verified on the live deployment |
| 24 Dec | Claude | Fix: live test showed the default model name was not found (404) → stable default model, automatic model discovery, admin AI status endpoint | Reproduced the 404 path with a stubbed client in tests; live check via /api/support/ai-status |
| 24 Dec | Claude | Day 4: batching, surge, retry slow-down/stop, admin cleanup, restaurants list, stricter AI guardrail, ARCHITECTURE.md | 81 tests, run 5x in a row to remove a flaky test (test cities repeated across files); simulator 200/200 delivered with 35 batched offers; the live AI answer "being prepared" (while PLACED) is now a guardrail test case |
| 24 Dec | Claude | Fix after live simulator run (200/200 delivered, 15,103 requests, 0 errors): result block was lost on Windows (exit before stdout flush); implausible GPS speed/heading no longer rejects the whole ping | Small local run prints the result; new test for a glitchy speed value |
