-- 003_payments_tracking.sql : processed payment webhook events + promised delivery time

-- Every webhook event we have processed, by the provider's event id.
-- The PRIMARY KEY is what makes webhook processing idempotent: the same event id can be stored only once.
CREATE TABLE payment_events (
  event_id     text PRIMARY KEY,
  type         text NOT NULL,
  order_id     uuid REFERENCES orders(id) ON DELETE SET NULL,
  amount       numeric(12, 2),
  outcome      text NOT NULL CHECK (outcome IN ('PAID', 'ALREADY_PAID', 'REFUND_PENDING', 'IGNORED')),
  signed_at    timestamptz NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payment_events_order_idx ON payment_events (order_id);

-- When we promised the food would arrive (15 min cooking + travel + 5 min buffer). An order is late after this.
ALTER TABLE orders ADD COLUMN promised_at timestamptz;
CREATE INDEX orders_late_idx ON orders (promised_at) WHERE status NOT IN ('DELIVERED', 'CANCELLED');
