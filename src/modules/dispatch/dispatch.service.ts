import type { PoolClient } from "pg";
import { env } from "../../config/env.js";
import { pool, withTransaction } from "../../db/pool.js";
import { domainEvents } from "../../lib/domainEvents.js";
import { ordersRepo } from "../orders/orders.repository.js";
import { findNearbyOnline, type NearbyRider } from "../riders/locationStore.js";
import { offersRepo } from "./offers.repository.js";
import { enqueueDispatch, getQueue, scheduleOfferTimeout } from "./queue.js";

/*
 * LOCK ORDER (the same everywhere, so two transactions can never deadlock):
 *     order row  ->  offer row  ->  rider row
 * Every function below that changes an offer first locks its order with SELECT ... FOR UPDATE.
 */

export type DispatchResult =
  | { result: "offered"; offerId: string; riderId: string; distanceKm: number; expiresAt: Date }
  | { result: "skipped"; why: string }
  | { result: "no_rider"; retryInMs: number };

/**
 * Called by the queue worker (never inside an HTTP request).
 * Finds the nearest online rider with a free slot within 5 km (then 10 km) and creates ONE offer.
 * Safe to run many times in parallel for the same order: the order row lock and the
 * "one PENDING offer per order" unique index make duplicates harmless no-ops.
 */
export async function dispatchOrder(orderId: string): Promise<DispatchResult> {
  const order = await ordersRepo.findById(pool, orderId);
  if (!order) return { result: "skipped", why: "order not found" };
  if (order.status !== "READY" || order.rider_id) return { result: "skipped", why: `order is ${order.status}${order.rider_id ? " and assigned" : ""}` };

  const radii = [...new Set([env.DISPATCH_RADIUS_KM, env.DISPATCH_MAX_RADIUS_KM])].sort((a, b) => a - b);
  for (const radiusKm of radii) {
    // Redis query happens BEFORE we take any database lock, so locks are held only for milliseconds.
    const nearby = await findNearbyOnline(order.pickup_lat, order.pickup_lng, radiusKm);
    if (nearby.length === 0) continue;
    const outcome = await withTransaction((tx) => tryOfferInTx(tx, orderId, nearby, radiusKm));
    if (outcome.result === "offered") {
      // The transaction has committed here, so it is now safe to start the timer and notify listeners.
      await scheduleOfferTimeout(outcome.offerId);
      domainEvents.emit("offer.created", {
        offerId: outcome.offerId,
        orderId,
        riderId: outcome.riderId,
        expiresAt: outcome.expiresAt,
        distanceKm: outcome.distanceKm,
      });
      return outcome;
    }
    if (outcome.result === "skipped") return outcome;
    // "none_free" at this radius -> try the wider radius
  }

  await recordNoRider(orderId);
  await enqueueDispatch(orderId, "retry_no_rider", env.DISPATCH_RETRY_MS);
  return { result: "no_rider", retryInMs: env.DISPATCH_RETRY_MS };
}

async function tryOfferInTx(
  tx: PoolClient,
  orderId: string,
  nearby: NearbyRider[],
  radiusKm: number,
): Promise<DispatchResult | { result: "none_free" }> {
  const order = await ordersRepo.findByIdForUpdate(tx, orderId);
  if (!order || order.status !== "READY" || order.rider_id) return { result: "skipped", why: "order no longer waiting" };

  const pending = await offersRepo.pendingForOrder(tx, orderId);
  if (pending) {
    if (pending.expires_at.getTime() > Date.now()) return { result: "skipped", why: "an offer is already open" };
    // Its timer was lost (e.g. Redis restart): close it here and continue.
    await offersRepo.closeIfPending(tx, pending.id, "EXPIRED");
    await ordersRepo.addEvent(tx, { orderId, type: "OFFER_EXPIRED", data: { offer_id: pending.id, rider_id: pending.rider_id } });
  }

  const tried = new Set(await offersRepo.recentlyTriedRiders(tx, orderId, env.DISPATCH_REOFFER_COOLDOWN_MS));
  const distance = new Map(nearby.map((n) => [n.riderId, n.distanceKm]));
  let candidates = nearby.map((n) => n.riderId).filter((id) => !tried.has(id));

  // Try a few times: a rider can fill up between our read and our lock.
  for (let i = 0; i < 5 && candidates.length > 0; i++) {
    // Nearest rider (in GEOSEARCH order) whose current load + open offers is below capacity.
    // SKIP LOCKED: if another dispatcher is busy with that rider right now, take the next one instead of waiting.
    const { rows } = await tx.query<{ id: string }>(
      `SELECT r.id FROM riders r
       WHERE r.id = ANY($1::uuid[])
         AND r.active_orders + (SELECT count(*) FROM offers f WHERE f.rider_id = r.id AND f.status = 'PENDING' AND f.expires_at > now()) < r.capacity
       ORDER BY array_position($1::uuid[], r.id)
       LIMIT 1
       FOR UPDATE OF r SKIP LOCKED`,
      [candidates],
    );
    const riderId = rows[0]?.id;
    if (!riderId) break;

    // Re-check with a fresh snapshot now that we hold the rider's lock.
    const { rows: load } = await tx.query<{ free: boolean }>(
      `SELECT r.active_orders + (SELECT count(*) FROM offers f WHERE f.rider_id = r.id AND f.status = 'PENDING' AND f.expires_at > now()) < r.capacity AS free
       FROM riders r WHERE r.id = $1`,
      [riderId],
    );
    if (!load[0]?.free) {
      candidates = candidates.filter((id) => id !== riderId);
      continue;
    }

    const attempt = (await offersRepo.countForOrder(tx, orderId)) + 1;
    const distanceKm = Math.round((distance.get(riderId) ?? 0) * 1000) / 1000;
    const offer = await offersRepo.insert(tx, { orderId, riderId, distanceKm, attempt, timeoutMs: env.OFFER_TIMEOUT_MS });
    await ordersRepo.addEvent(tx, {
      orderId,
      type: "OFFER_CREATED",
      data: { offer_id: offer.id, rider_id: riderId, distance_km: distanceKm, radius_km: radiusKm, attempt },
    });
    return { result: "offered", offerId: offer.id, riderId, distanceKm, expiresAt: offer.expires_at };
  }
  return { result: "none_free" };
}

/** Store one "no rider available" event per waiting period (not one every 10 s), for timeline and AI support. */
async function recordNoRider(orderId: string): Promise<void> {
  const { rows } = await pool.query<{ type: string }>("SELECT type FROM order_events WHERE order_id = $1 ORDER BY id DESC LIMIT 1", [orderId]);
  if (rows[0]?.type !== "NO_RIDER_AVAILABLE") {
    await ordersRepo.addEvent(pool, { orderId, type: "NO_RIDER_AVAILABLE", data: { max_radius_km: env.DISPATCH_MAX_RADIUS_KM } });
  }
}

/**
 * Offer timer fired (30 s). If the rider has not answered, the offer becomes EXPIRED and the order is
 * dispatched again to the next rider. If the rider already accepted/rejected, this does nothing.
 */
export async function expireOffer(offerId: string): Promise<"expired" | "not_pending" | "not_due"> {
  const offer = await offersRepo.findById(pool, offerId);
  if (!offer || offer.status !== "PENDING") return "not_pending";
  if (offer.expires_at.getTime() > Date.now()) {
    await scheduleOfferTimeoutAt(offerId, offer.expires_at.getTime() - Date.now());
    return "not_due";
  }
  const expired = await withTransaction(async (tx) => {
    await ordersRepo.findByIdForUpdate(tx, offer.order_id); // lock order first (lock order rule)
    const closed = await offersRepo.closeIfPending(tx, offerId, "EXPIRED");
    if (closed) {
      await ordersRepo.addEvent(tx, { orderId: offer.order_id, type: "OFFER_EXPIRED", data: { offer_id: offerId, rider_id: offer.rider_id } });
    }
    return closed;
  });
  if (!expired) return "not_pending";
  await enqueueDispatch(offer.order_id, "offer_expired");
  return "expired";
}

async function scheduleOfferTimeoutAt(offerId: string, delayMs: number) {
  // No jobId here: the original timer job is still running, so a fixed id would be ignored.
  await getQueue().add("offer-timeout", { offerId }, { delay: Math.max(0, delayMs) + 250 });
}
