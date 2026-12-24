import { pool, withTransaction } from "../../db/pool.js";
import { redis } from "../../lib/redis.js";
import { metaKey, riderOrdersKey } from "../tracking/trackingStore.js";

/**
 * Clean up stale test data (e.g. after a simulator run against the live site).
 * Cancels every unfinished order older than N minutes, closes their open offers, and recomputes every
 * rider's load from the orders table (so no rider is left "full" because of abandoned orders).
 * Nothing is deleted: cancelled orders keep their full timeline. Safe to run more than once.
 * Bulk statements, one transaction, locks taken in the same order as everywhere else (orders -> offers -> riders).
 */
export async function cleanupStale(olderThanMin: number, dryRun: boolean) {
  if (dryRun) {
    const { rows } = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM orders WHERE status NOT IN ('DELIVERED', 'CANCELLED') AND created_at < now() - ($1::int * interval '1 minute')",
      [olderThanMin],
    );
    return { dry_run: true, would_cancel_orders: rows[0]!.n };
  }
  return withTransaction(async (tx) => {
    const { rows: stale } = await tx.query<{ id: string; rider_id: string | null }>(
      `SELECT id, rider_id FROM orders
       WHERE status NOT IN ('DELIVERED', 'CANCELLED') AND created_at < now() - ($1::int * interval '1 minute')
       ORDER BY id FOR UPDATE`,
      [olderThanMin],
    );
    const ids = stale.map((o) => o.id);
    let offersClosed = 0;
    if (ids.length) {
      await tx.query(
        `UPDATE orders SET status = 'CANCELLED', cancelled_at = now(), updated_at = now(),
                cancel_reason = 'stale test data (admin cleanup)',
                payment_status = CASE WHEN payment_status = 'PAID' THEN 'REFUND_PENDING' ELSE payment_status END
         WHERE id = ANY($1::uuid[])`,
        [ids],
      );
      offersClosed =
        (await tx.query("UPDATE offers SET status = 'CANCELLED', responded_at = now() WHERE order_id = ANY($1::uuid[]) AND status = 'PENDING'", [ids])).rowCount ?? 0;
      await tx.query(
        `INSERT INTO order_events (order_id, type, to_status, actor_role, data)
         SELECT unnest($1::uuid[]), 'STATUS_CHANGED', 'CANCELLED', 'admin', '{"reason":"stale test data (admin cleanup)"}'::jsonb`,
        [ids],
      );
    }
    // Repair every rider's load from the truth (orders they really carry).
    const repaired = await tx.query(
      `UPDATE riders r SET active_orders = sub.n
       FROM (SELECT r2.id, (SELECT count(*) FROM orders o WHERE o.rider_id = r2.id AND o.status IN ('READY', 'PICKED_UP'))::int AS n FROM riders r2) sub
       WHERE r.id = sub.id AND r.active_orders <> sub.n`,
    );

    // Tracking bookkeeping in Redis for the cancelled orders
    if (stale.length) {
      const m = redis.multi();
      for (const o of stale) {
        m.del(metaKey(o.id));
        if (o.rider_id) m.srem(riderOrdersKey(o.rider_id), o.id);
      }
      await m.exec();
    }
    return { dry_run: false, cancelled_orders: ids.length, closed_offers: offersClosed, riders_repaired: repaired.rowCount ?? 0 };
  });
}
