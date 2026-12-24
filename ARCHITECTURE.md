# Tomato Live — Architecture

One deployable (a modular monolith): the HTTP API, the BullMQ dispatch worker, background jobs and the SSE
gateway run in one Node.js process, but in separate modules that talk through a database, a queue and
in-process events. Any module can be moved to its own process later without changing the others.

## 1. System diagram

```mermaid
flowchart LR
  subgraph Clients
    C[Customer app]
    R[Restaurant app]
    D[Rider app<br/>ping every 5 s]
    P[Payment provider]
    J[Ops / admin]
  end

  subgraph API["Node.js process (Render web service)"]
    direction TB
    H[Express HTTP API<br/>auth · validation · rate limit · errors]
    W[Dispatch worker<br/>BullMQ consumer]
    G[SSE gateway<br/>1 Redis subscriber → many streams]
    B[Background jobs<br/>offline sweeper · reconciler]
    AI[AI support<br/>Gemini + tools + guardrails]
  end

  PG[(PostgreSQL · Neon<br/>source of truth)]
  RD[(Redis · Render Key Value<br/>GEO · queue · pub/sub · rate limits)]
  GM[[Google Gemini API]]

  C & R & D & J -->|HTTPS + JWT| H
  P -->|signed webhook| H
  C -->|GET /orders/:id/track| G
  H --> PG
  H -->|GEOADD, publish, enqueue| RD
  W -->|GEOSEARCH, jobs| RD
  W -->|row locks| PG
  RD -->|pub/sub| G
  B --> RD
  B -.->|only after Redis data loss| PG
  AI --> PG & RD
  AI --> GM
```

## 2. Modules

| Module | Responsibility | Key files |
|---|---|---|
| `auth` | JWT (HS256, pinned), roles, scrypt passwords | `jwt.ts`, `middleware/auth.ts` |
| `orders` | state machine, idempotent create, timeline | `stateMachine.ts`, `orders.service.ts` |
| `payments` | HMAC verification, once-only processing | `signature.ts`, `payments.service.ts` |
| `riders` | location ingest (Redis only), status, offers API | `locationStore.ts`, `riders.service.ts` |
| `dispatch` | queue, worker, offers, accept/reject, timeouts, batching, surge, reconciler | `dispatch.service.ts`, `offers.service.ts`, `surge.ts` |
| `tracking` | ETA, SSE gateway, Redis pub/sub fan-out | `eta.ts`, `sseGateway.ts`, `tracking.service.ts` |
| `support` | AI answers with tools, guardrails, delay classifier | `llm.ts`, `support.service.ts`, `delay.ts` |
| `admin`, `restaurants`, `eval` | cleanup, restaurant list/surge, test hook | |

Layers inside a module: **routes** (HTTP + OpenAPI) → **controller** (parse/validate) → **service** (rules,
transactions) → **repository** (SQL). Cross-module reactions go through `domainEvents`, emitted only **after
commit** (e.g. `order.status_changed` → dispatch enqueues on READY, tracking publishes to SSE).

## 3. Order lifecycle

```mermaid
stateDiagram-v2
  [*] --> PLACED: customer (Idempotency-Key)
  PLACED --> ACCEPTED: restaurant, only if PAID
  ACCEPTED --> READY: restaurant → dispatch job queued
  READY --> PICKED_UP: assigned rider
  PICKED_UP --> DELIVERED: assigned rider
  PLACED --> CANCELLED: customer / restaurant / admin
  ACCEPTED --> CANCELLED: restaurant / admin
  READY --> CANCELLED: admin
  DELIVERED --> [*]
  CANCELLED --> [*]
```

Assignment is **not** a status: a READY order gets `rider_id` when a rider accepts an offer.

## 4. Dispatch: how double assignment is prevented

```mermaid
sequenceDiagram
  participant Rest as Restaurant
  participant API
  participant Q as BullMQ (Redis)
  participant W as Worker
  participant RG as Redis GEO
  participant DB as Postgres
  participant Rider

  Rest->>API: POST /orders/:id/status READY
  API->>DB: UPDATE status (row locked) + event
  API-->>Rest: 200 (nobody assigned yet)
  API->>Q: add "dispatch" (priority = ready time)
  Q->>W: job
  W->>RG: GEOSEARCH 10 km + ZMSCORE last-seen (drop silent > 60 s)
  W->>DB: measure surge (waiting orders vs free riders)
  W->>DB: BEGIN, lock order, pick best rider FOR UPDATE SKIP LOCKED, INSERT offer (expires_at = now()+30s), COMMIT
  W->>Q: add "offer-timeout" (delay 30 s)
  Rider->>API: GET /riders/:id/offers
  Rider->>API: POST /offers/:offerId/accept
  API->>DB: BEGIN, lock order → offer → rider, conditional UPDATEs, COMMIT
  API-->>Rider: 200 assigned  (or 409 OFFER_EXPIRED / RIDER_AT_CAPACITY)
  Note over Q,W: If no accept in 30 s: timeout job → offer EXPIRED → dispatch next rider
```

**Four independent layers** — any one of them alone stops a double assignment:

1. **Row lock** on the order (`SELECT … FOR UPDATE`) for every accept, cancel, expiry and offer creation.
   Locks are always taken in the same order — **order → offer → rider** — so transactions cannot deadlock.
2. **Conditional writes**: offer `status = 'PENDING' AND expires_at > now()`, order `rider_id IS NULL`,
   rider `active_orders < capacity`. If any changes 0 rows, the whole transaction rolls back.
3. **Unique partial indexes**: at most one `PENDING` and one `ACCEPTED` offer per order.
4. **CHECK constraint** `active_orders <= capacity` on `riders`.

**Rider accepts after the timeout** → the database clock decides (`expires_at > now()`), not the timer:
the accept gets `409 OFFER_EXPIRED`, the offer is marked EXPIRED, and the order has already moved on.
A slow or lost timer can never let a late accept through.

**Parallel dispatchers** use `FOR UPDATE SKIP LOCKED` on riders: if another worker is offering to a rider right
now, this one takes the next rider instead of waiting.

## 5. Location writes and how they scale

A ping (`POST /riders/:id/location`) is **one Redis round trip** (MULTI: `GEOADD`, `ZADD lastseen`, `HSET`),
then one `SMEMBERS` + `PUBLISH` per order the rider carries. **No Postgres access**: the rider identity comes
from the signed JWT, and the server clock sets "last seen".

- 100 riders × 1 ping / 5 s = 20 writes/s; Redis handles >100k simple ops/s on one core.
- Offline = `now - lastseen > 60 s`, checked with one `ZMSCORE` during dispatch; a 10 s sweeper removes silent
  riders from the GEO set (Redis only).
- To grow further: shard the GEO set by city/zone key, batch pings in a pipeline, and run several API
  instances (SSE fan-out already goes through Redis pub/sub, so it works across instances).

## 6. Data model

```mermaid
erDiagram
  users ||--o| restaurants : "is a"
  users ||--o| riders : "is a"
  users ||--o{ orders : "customer places"
  restaurants ||--o{ orders : receives
  riders ||--o{ orders : delivers
  orders ||--o{ order_events : timeline
  orders ||--o{ offers : "offered as"
  riders ||--o{ offers : receives
  orders ||--o{ payment_events : "paid by"
  users ||--o{ idempotency_keys : sends

  users {
    uuid id PK
    text role
    text email UK
    text password_hash
    float lat
    float lng
  }
  riders {
    uuid id PK
    int capacity
    int active_orders "CHECK <= capacity"
  }
  orders {
    uuid id PK
    text status
    text payment_status
    numeric total
    uuid rider_id
    timestamptz promised_at
  }
  offers {
    uuid id PK
    uuid order_id
    uuid rider_id
    text status
    timestamptz expires_at
    uuid[] batched_with
  }
  order_events {
    bigint id PK
    uuid order_id
    text type
    jsonb data
  }
  payment_events {
    text event_id PK
    text outcome
  }
  idempotency_keys {
    uuid user_id PK
    text key PK
    text request_hash
    uuid order_id
  }
```

Redis keys: `riders:geo` (GEO), `riders:lastseen` (ZSET), `rider:loc:<id>` (HASH), `rider:orders:<id>` (SET),
`track:meta:<orderId>` (HASH), `track:<orderId>` (pub/sub channel), `surge:<cell>` (2 min), `rl:*` (rate
limits), `bull:dispatch:*` (queue).

## 7. Other key flows

- **Idempotent order create**: `INSERT INTO idempotency_keys … ON CONFLICT DO NOTHING` in the same transaction as
  the order. A parallel retry waits on the unique index, then replays the stored order. Same key + different body → 422.
- **Payment webhook**: HMAC-SHA256 over the **raw** body, constant-time compare, ±5 min timestamp window (replay),
  `payment_events.event_id` primary key (once-only), amount must equal total. One transaction.
- **Live tracking**: domain events and pings → `PUBLISH track:<orderId>` → each process's single subscriber →
  SSE streams. Events: `snapshot`, `status`, `payment`, `rider_assigned`, `location` (with ETA), `end`.
- **ETA**: haversine × 1.3 at rider speed (10–40 km/h, default 20); stage-aware (cooking, waiting for rider,
  rider → restaurant → customer, rider → customer); plus surge wait before assignment.
- **AI support**: Gemini gets 4 argument-less tools bound to the caller's order; answers are rejected (rules
  fallback) if no tool was used or the text contradicts the real status/payment/rider facts.
- **Batching**: prefer a rider already carrying an order from the same restaurant (≤ 0.5 km) whose drop is
  ≤ 2 km from this drop, if they are at most 2 km further than the nearest free rider.
- **Surge**: waiting orders > free riders (≥ 3 waiting) in the area → search the full radius at once, oldest
  orders first (queue priority), extra wait added to ETAs and to new orders' promised time.

## 8. Failure handling

| Failure | Behaviour |
|---|---|
| Redis restarts (free plan: no persistence) | marker key disappears → reconciler rebuilds dispatch jobs, offer timers and tracking data from Postgres |
| Worker crashes mid-job | BullMQ re-queues stalled jobs; all handlers are idempotent |
| Offer timer lost | next dispatch run closes the overdue offer; accept checks `expires_at` itself |
| Enqueue fails after commit | logged; reconciler picks up READY orders without a rider |
| Gemini down / quota / unknown model | rule-based answer from the same data; model auto-discovery on "not found" |
| Rider app goes silent | excluded from dispatch after 60 s; shown as `RIDER_OFFLINE` delay reason |
| Nobody free for a long time | retries 10 s → 60 s, stop after 2 h (`DISPATCH_STALLED`, visible to ops) |

## 9. Trade-offs (and why)

| Decision | Why | Cost |
|---|---|---|
| Modular monolith, worker in-process | brief allows one deployable; free tier has no separate worker | API and worker share CPU; split later by starting the worker alone |
| Postgres locks for correctness, Redis for speed | strong guarantees where money/assignment matter; Redis for 5 s pings | dispatch pays a few ms of DB time per offer |
| Redis GEO, not PostGIS | O(log n) writes with no DB load; Neon compute budget | rebuilds after Redis data loss (handled) |
| SSE, not WebSocket | one-way updates; plain HTTP through proxies; simple auth via `?token=` | no client→server messages (not needed) |
| Haversine ETA, no map API | no quota or key; deterministic and explainable | less accurate than road routing |
| Sequential offers (one rider at a time) | matches the brief; no wasted rider attention | slower than broadcasting when many decline |
| Rules decide facts, AI only words them | "never invent a status" | answers are less free-form |
| Free tier (Render, Neon, Render Key Value) | cost | cold-start risk (UptimeRobot pings `/health`, which never touches the DB) |
