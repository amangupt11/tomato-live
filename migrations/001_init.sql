-- 001_init.sql : users, restaurants, riders, orders, order events, idempotency keys
-- Postgres is the source of truth. Redis only holds data we can rebuild.

CREATE TABLE users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role          text NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name          text NOT NULL,
  email         text UNIQUE,
  password_hash text,
  -- home location (customers) or shop location (restaurants); optional
  lat           double precision,
  lng           double precision,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE restaurants (
  id         uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  name       text NOT NULL,
  lat        double precision NOT NULL,
  lng        double precision NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE riders (
  id            uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  capacity      int NOT NULL DEFAULT 2 CHECK (capacity BETWEEN 1 AND 5),
  active_orders int NOT NULL DEFAULT 0,
  created_at    timestamptz NOT NULL DEFAULT now(),
  -- last line of defence: the database itself refuses to overload a rider
  CONSTRAINT riders_load_within_capacity CHECK (active_orders >= 0 AND active_orders <= capacity)
);

CREATE TABLE orders (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id    uuid NOT NULL REFERENCES users(id),
  restaurant_id  uuid NOT NULL REFERENCES restaurants(id),
  rider_id       uuid REFERENCES riders(id),
  status         text NOT NULL DEFAULT 'PLACED'
                 CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status text NOT NULL DEFAULT 'PENDING'
                 CHECK (payment_status IN ('PENDING', 'PAID', 'REFUND_PENDING')),
  items          jsonb NOT NULL DEFAULT '[]'::jsonb,
  total          numeric(12, 2) NOT NULL CHECK (total >= 0),
  currency       text NOT NULL DEFAULT 'INR',
  pickup_lat     double precision NOT NULL,
  pickup_lng     double precision NOT NULL,
  delivery_lat   double precision NOT NULL,
  delivery_lng   double precision NOT NULL,
  cancel_reason  text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  paid_at        timestamptz,
  accepted_at    timestamptz,
  ready_at       timestamptz,
  assigned_at    timestamptz,
  picked_up_at   timestamptz,
  delivered_at   timestamptz,
  cancelled_at   timestamptz
);
CREATE INDEX orders_customer_idx   ON orders (customer_id, created_at DESC);
CREATE INDEX orders_restaurant_idx ON orders (restaurant_id, created_at DESC);
CREATE INDEX orders_rider_active_idx ON orders (rider_id) WHERE status IN ('READY', 'PICKED_UP');
CREATE INDEX orders_ready_unassigned_idx ON orders (ready_at) WHERE status = 'READY' AND rider_id IS NULL;

-- Append-only timeline. Used for GET /orders/:id, tracking history and AI support.
CREATE TABLE order_events (
  id          bigserial PRIMARY KEY,
  order_id    uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  type        text NOT NULL,
  from_status text,
  to_status   text,
  actor_role  text,
  actor_id    uuid,
  data        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_events_order_idx ON order_events (order_id, id);

-- Idempotency for POST /api/orders. Scoped per user so two customers can reuse the same key safely.
CREATE TABLE idempotency_keys (
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key             text NOT NULL,
  request_hash    text NOT NULL,
  order_id        uuid REFERENCES orders(id) ON DELETE CASCADE,
  response_status int,
  response_body   jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, key)
);
