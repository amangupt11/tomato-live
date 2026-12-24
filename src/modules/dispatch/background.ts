import { pool } from "../../db/pool.js";
import { domainEvents } from "../../lib/domainEvents.js";
import { redis } from "../../lib/redis.js";
import { logger } from "../../utils/logger.js";
import { sweepOffline } from "../riders/locationStore.js";
import { rebuildTracking } from "../tracking/tracking.service.js";
import { expireOffer } from "./dispatch.service.js";
import { closeQueue, enqueueDispatch, scheduleOfferTimeout } from "./queue.js";

/**
 * Wiring: when an order becomes READY, put a dispatch job on the queue.
 * The HTTP request that set READY returns immediately; the worker does the matching.
 */
export function registerDispatchListeners() {
  domainEvents.on("order.status_changed", async ({ order, to }) => {
    if (to === "READY") await enqueueDispatch(order.id, "order_ready", 0, { readyAt: order.ready_at });
  });
}

/**
 * RECONCILER — safety net if Redis loses its data (the free Key Value has no persistence).
 * Postgres is the truth, so we can rebuild all queue work from it:
 *   - READY orders without a rider      -> dispatch again
 *   - PENDING offers                    -> restart their timers (expired ones are closed at once)
 * To protect Neon's free compute budget it does NOT poll Postgres. It runs at startup, and then
 * only when a marker key in Redis has disappeared (which means Redis restarted and lost data).
 */
const MARKER_KEY = "tomato:queue-state-ok";

export async function reconcile(trigger: string): Promise<{ orders: number; offers: number }> {
  const { rows: orders } = await pool.query<{ id: string; ready_at: Date | null }>(
    "SELECT id, ready_at FROM orders WHERE status = 'READY' AND rider_id IS NULL ORDER BY ready_at",
  );
  const { rows: offers } = await pool.query<{ id: string; overdue: boolean }>(
    "SELECT id, expires_at <= now() AS overdue FROM offers WHERE status = 'PENDING'",
  );
  for (const o of offers) {
    if (o.overdue) await expireOffer(o.id);
    else await scheduleOfferTimeout(o.id);
  }
  for (const o of orders) await enqueueDispatch(o.id, `reconcile:${trigger}`, 0, { readyAt: o.ready_at });
  const tracked = await rebuildTracking();
  await redis.set(MARKER_KEY, new Date().toISOString());
  if (orders.length || offers.length || tracked) logger.info({ trigger, orders: orders.length, offers: offers.length, tracked }, "reconciled dispatch state");
  return { orders: orders.length, offers: offers.length };
}

let timers: NodeJS.Timeout[] = [];

export function startBackgroundJobs() {
  // Offline sweeper: Redis only, every 10 s.
  timers.push(
    setInterval(() => {
      sweepOffline().catch((err) => logger.warn({ err: err.message }, "offline sweep failed"));
    }, 10_000),
  );
  // Marker check: Redis only, every 30 s. Postgres is touched only if Redis lost its data.
  timers.push(
    setInterval(async () => {
      try {
        if (!(await redis.exists(MARKER_KEY))) await reconcile("redis_data_lost");
      } catch (err) {
        logger.warn({ err: (err as Error).message }, "reconcile check failed");
      }
    }, 30_000),
  );
  timers.forEach((t) => t.unref());
  reconcile("startup").catch((err) => logger.error({ err }, "startup reconcile failed"));
}

export async function stopBackgroundJobs() {
  timers.forEach(clearInterval);
  timers = [];
  await closeQueue().catch(() => undefined);
}
