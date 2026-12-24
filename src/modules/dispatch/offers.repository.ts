import type { Db } from "../../db/pool.js";

export type OfferStatus = "PENDING" | "ACCEPTED" | "REJECTED" | "EXPIRED" | "CANCELLED";

export interface OfferRow {
  id: string;
  order_id: string;
  rider_id: string;
  status: OfferStatus;
  distance_km: number | null;
  attempt: number;
  created_at: Date;
  expires_at: Date;
  responded_at: Date | null;
  batched_with: string[] | null;
}

export const offersRepo = {
  async findById(db: Db, id: string): Promise<OfferRow | null> {
    const { rows } = await db.query<OfferRow>("SELECT * FROM offers WHERE id = $1", [id]);
    return rows[0] ?? null;
  },

  async pendingForOrder(db: Db, orderId: string): Promise<OfferRow | null> {
    const { rows } = await db.query<OfferRow>("SELECT * FROM offers WHERE order_id = $1 AND status = 'PENDING'", [orderId]);
    return rows[0] ?? null;
  },

  async countForOrder(db: Db, orderId: string): Promise<number> {
    const { rows } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM offers WHERE order_id = $1", [orderId]);
    return rows[0]!.n;
  },

  /** Riders who already had this order recently (rejected / let it expire) - skip them for a while. */
  async recentlyTriedRiders(db: Db, orderId: string, cooldownMs: number): Promise<string[]> {
    const { rows } = await db.query<{ rider_id: string }>(
      `SELECT DISTINCT rider_id FROM offers
       WHERE order_id = $1 AND created_at > now() - ($2::int * interval '1 millisecond')`,
      [orderId, cooldownMs],
    );
    return rows.map((r) => r.rider_id);
  },

  async insert(
    db: Db,
    o: { orderId: string; riderId: string; distanceKm: number; attempt: number; timeoutMs: number; batchedWith?: string[] },
  ): Promise<OfferRow> {
    const { rows } = await db.query<OfferRow>(
      `INSERT INTO offers (order_id, rider_id, distance_km, attempt, expires_at, batched_with)
       VALUES ($1, $2, $3, $4, now() + ($5::int * interval '1 millisecond'), $6::uuid[]) RETURNING *`,
      [o.orderId, o.riderId, o.distanceKm, o.attempt, o.timeoutMs, o.batchedWith?.length ? o.batchedWith : null],
    );
    return rows[0]!;
  },

  /** PENDING -> new status, only if still PENDING. Returns the row if this call made the change. */
  async closeIfPending(db: Db, id: string, to: Exclude<OfferStatus, "PENDING" | "ACCEPTED">): Promise<OfferRow | null> {
    const { rows } = await db.query<OfferRow>(
      `UPDATE offers SET status = $2, responded_at = now() WHERE id = $1 AND status = 'PENDING' RETURNING *`,
      [id, to],
    );
    return rows[0] ?? null;
  },

  async cancelPendingForOrder(db: Db, orderId: string): Promise<number> {
    const { rowCount } = await db.query(
      "UPDATE offers SET status = 'CANCELLED', responded_at = now() WHERE order_id = $1 AND status = 'PENDING'",
      [orderId],
    );
    return rowCount ?? 0;
  },

  async pendingForRider(db: Db, riderId: string) {
    const { rows } = await db.query(
      `SELECT f.id AS offer_id, f.order_id, f.expires_at, f.created_at, f.distance_km, f.batched_with,
              o.total, o.pickup_lat, o.pickup_lng, o.delivery_lat, o.delivery_lng, o.restaurant_id
       FROM offers f JOIN orders o ON o.id = f.order_id
       WHERE f.rider_id = $1 AND f.status = 'PENDING' AND f.expires_at > now()
       ORDER BY f.created_at`,
      [riderId],
    );
    return rows as Array<{
      offer_id: string;
      order_id: string;
      expires_at: Date;
      created_at: Date;
      distance_km: number | null;
      batched_with: string[] | null;
      total: number;
      pickup_lat: number;
      pickup_lng: number;
      delivery_lat: number;
      delivery_lng: number;
      restaurant_id: string;
    }>;
  },
};
