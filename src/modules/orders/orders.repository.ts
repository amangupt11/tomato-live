import type { Db } from "../../db/pool.js";
import type { OrderStatus } from "./stateMachine.js";

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: "PENDING" | "PAID" | "REFUND_PENDING";
  items: Array<{ name: string; price: number; qty: number }>;
  total: number;
  currency: string;
  pickup_lat: number;
  pickup_lng: number;
  delivery_lat: number;
  delivery_lng: number;
  cancel_reason: string | null;
  created_at: Date;
  updated_at: Date;
  paid_at: Date | null;
  accepted_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
  promised_at: Date | null;
}

export interface OrderEventRow {
  id: string;
  order_id: string;
  type: string;
  from_status: string | null;
  to_status: string | null;
  actor_role: string | null;
  actor_id: string | null;
  data: Record<string, unknown>;
  created_at: Date;
}

export const ordersRepo = {
  async insert(
    db: Db,
    o: {
      customerId: string;
      restaurantId: string;
      items: unknown[];
      total: number;
      pickup: { lat: number; lng: number };
      delivery: { lat: number; lng: number };
      promisedMinutes: number;
    },
  ): Promise<OrderRow> {
    const { rows } = await db.query<OrderRow>(
      `INSERT INTO orders (customer_id, restaurant_id, items, total, pickup_lat, pickup_lng, delivery_lat, delivery_lng, promised_at)
       VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8, now() + ($9::float8 * interval '1 minute')) RETURNING *`,
      [o.customerId, o.restaurantId, JSON.stringify(o.items), o.total, o.pickup.lat, o.pickup.lng, o.delivery.lat, o.delivery.lng, o.promisedMinutes],
    );
    return rows[0]!;
  },

  async findById(db: Db, id: string): Promise<OrderRow | null> {
    const { rows } = await db.query<OrderRow>("SELECT * FROM orders WHERE id = $1", [id]);
    return rows[0] ?? null;
  },

  /** Locks the row until the transaction ends, so two status changes cannot race. */
  async findByIdForUpdate(db: Db, id: string): Promise<OrderRow | null> {
    const { rows } = await db.query<OrderRow>("SELECT * FROM orders WHERE id = $1 FOR UPDATE", [id]);
    return rows[0] ?? null;
  },

  async setStatus(db: Db, id: string, to: OrderStatus, timestampColumn: string | null, extra: { cancelReason?: string; paymentStatus?: string } = {}) {
    // timestampColumn comes from our own constant map (STATUS_TIMESTAMP), never from user input.
    const sets = ["status = $2", "updated_at = now()"];
    const params: unknown[] = [id, to];
    if (timestampColumn) sets.push(`${timestampColumn} = now()`);
    if (extra.cancelReason !== undefined) {
      params.push(extra.cancelReason);
      sets.push(`cancel_reason = $${params.length}`);
    }
    if (extra.paymentStatus !== undefined) {
      params.push(extra.paymentStatus);
      sets.push(`payment_status = $${params.length}`);
    }
    const { rows } = await db.query<OrderRow>(`UPDATE orders SET ${sets.join(", ")} WHERE id = $1 RETURNING *`, params);
    return rows[0]!;
  },

  async listFor(db: Db, user: { id: string; role: string }, limit: number): Promise<OrderRow[]> {
    const column = { customer: "customer_id", restaurant: "restaurant_id", rider: "rider_id" }[user.role];
    if (!column) {
      const { rows } = await db.query<OrderRow>("SELECT * FROM orders ORDER BY created_at DESC LIMIT $1", [limit]);
      return rows;
    }
    const { rows } = await db.query<OrderRow>(`SELECT * FROM orders WHERE ${column} = $1 ORDER BY created_at DESC LIMIT $2`, [user.id, limit]);
    return rows;
  },

  async addEvent(
    db: Db,
    e: { orderId: string; type: string; from?: string | null; to?: string | null; actorRole?: string | null; actorId?: string | null; data?: Record<string, unknown> },
  ): Promise<void> {
    await db.query(
      `INSERT INTO order_events (order_id, type, from_status, to_status, actor_role, actor_id, data)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [e.orderId, e.type, e.from ?? null, e.to ?? null, e.actorRole ?? null, e.actorId ?? null, JSON.stringify(e.data ?? {})],
    );
  },

  async events(db: Db, orderId: string): Promise<OrderEventRow[]> {
    const { rows } = await db.query<OrderEventRow>("SELECT * FROM order_events WHERE order_id = $1 ORDER BY id", [orderId]);
    return rows;
  },
};

export const restaurantsRepo = {
  async findById(db: Db, id: string): Promise<{ id: string; name: string; lat: number; lng: number } | null> {
    const { rows } = await db.query("SELECT id, name, lat, lng FROM restaurants WHERE id = $1", [id]);
    return rows[0] ?? null;
  },
};

export const idempotencyRepo = {
  /** Returns true if we claimed the key; false if it already existed (waits if another request holds it). */
  async claim(db: Db, userId: string, key: string, requestHash: string): Promise<boolean> {
    const { rowCount } = await db.query(
      `INSERT INTO idempotency_keys (user_id, key, request_hash) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [userId, key, requestHash],
    );
    return rowCount === 1;
  },

  async complete(db: Db, userId: string, key: string, orderId: string, status: number, body: unknown): Promise<void> {
    await db.query(
      `UPDATE idempotency_keys SET order_id = $3, response_status = $4, response_body = $5::jsonb WHERE user_id = $1 AND key = $2`,
      [userId, key, orderId, status, JSON.stringify(body)],
    );
  },

  async find(db: Db, userId: string, key: string) {
    const { rows } = await db.query<{ request_hash: string; order_id: string | null; response_status: number | null }>(
      "SELECT request_hash, order_id, response_status FROM idempotency_keys WHERE user_id = $1 AND key = $2",
      [userId, key],
    );
    return rows[0] ?? null;
  },
};
