-- 002_offers.sql : delivery offers made to riders by the dispatch worker

CREATE TABLE offers (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id     uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id     uuid NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
  status       text NOT NULL DEFAULT 'PENDING'
               CHECK (status IN ('PENDING', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED')),
  distance_km  double precision,
  attempt      int NOT NULL DEFAULT 1,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  responded_at timestamptz
);

-- Guard 1: an order can have at most ONE open offer at a time (enforced by the database).
CREATE UNIQUE INDEX offers_one_pending_per_order ON offers (order_id) WHERE status = 'PENDING';
-- Guard 2: an order can be ACCEPTED by at most one rider, ever.
CREATE UNIQUE INDEX offers_one_accepted_per_order ON offers (order_id) WHERE status = 'ACCEPTED';

CREATE INDEX offers_rider_pending_idx ON offers (rider_id) WHERE status = 'PENDING';
CREATE INDEX offers_order_idx ON offers (order_id, created_at DESC);
