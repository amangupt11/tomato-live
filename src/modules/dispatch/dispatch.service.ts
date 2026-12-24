import type { PoolClient } from "pg";
import { env } from "../../config/env.js";
import { pool, withTransaction } from "../../db/pool.js";
import { domainEvents } from "../../lib/domainEvents.js";
import { haversineKm } from "../../utils/geo.js";
import { ordersRepo, type OrderRow } from "../orders/orders.repository.js";
import { findNearbyOnline, type NearbyRider } from "../riders/locationStore.js";
import { offersRepo } from "./offers.repository.js";
import { enqueueDispatch, getQueue, scheduleOfferTimeout } from "./queue.js";
import { measureSurge, type SurgeState } from "./surge.js";

/*
 * LOCK ORDER (the same everywhere, so two transactions can never deadlock):
 *     order row  ->  offer row  ->  rider row
 * Every function below that changes an offer first locks its order with SELECT ... FOR UPDATE.
 */

export type DispatchResult =
  | { result: "offered"; offerId: string; riderId: string; distanceKm: number; expiresAt: Date; batchedWith: string[]; surge: boolean }
  | { result: "skipped"; why: string }
  | { result: "no_rider"; retryInMs: number; surge: boolean }
  | { result: "stalled"; waitedMin: number };

/** Retry delay when nobody is free: 10 s, 20 s, 40 s, then 60 s (configurable). */
export const retryDelayMs = (noRider: number) => Math.min(env.DISPATCH_RETRY_MAX_MS, env.DISPATCH_RETRY_MS * 2 ** Math.max(0, noRider));

/**
 * Called by the queue worker (never inside an HTTP request).
 * 1. One GEOSEARCH in Redis for online riders within the max radius (10 km), nearest first.
 * 2. Measure surge (waiting orders vs free riders nearby). In surge, search the full 10 km at once;
 *    otherwise try 5 km first, then 10 km.
 * 3. In one short transaction, offer the order to ONE rider (batching preference + nearest with a free slot).
 * 4. Nobody free: retry later with a growing delay; give up after 2 hours (DISPATCH_STALLED).
 * Safe to run many times in parallel for the same order: the order row lock and the
 * "one PENDING offer per order" unique index make duplicates harmless no-ops.
 */
export async function dispatchOrder(orderId: string, noRider = 0): Promise<DispatchResult> {
  const order = await ordersRepo.findById(pool, orderId);
  if (!order) return { result: "skipped", why: "order not found" };
  if (order.status !== "READY" || order.rider_id) return { result: "skipped", why: `order is ${order.status}${order.rider_id ? " and assigned" : ""}` };

  // Redis query happens BEFORE we take any database lock, so locks are held only for milliseconds.
  const nearbyAll = await findNearbyOnline(order.pickup_lat, order.pickup_lng, env.DISPATCH_MAX_RADIUS_KM);
  const surge = await measureSurge({ lat: order.pickup_lat, lng: order.pickup_lng }, nearbyAll);

  const radii = surge.active
    ? [env.DISPATCH_MAX_RADIUS_KM]
    : [...new Set([env.DISPATCH_RADIUS_KM, env.DISPATCH_MAX_RADIUS_KM])].sort((a, b) => a - b);
  for (const radiusKm of radii) {
    const nearby = nearbyAll.filter((n) => n.distanceKm <= radiusKm);
    if (nearby.length === 0) continue;
    const outcome = await withTransaction((tx) => tryOfferInTx(tx, orderId, nearby, radiusKm, surge));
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

  return handleNoRider(order, noRider, surge);
}

async function handleNoRider(order: OrderRow, noRider: number, surge: SurgeState): Promise<DispatchResult> {
  const waitedMs = Date.now() - (order.ready_at?.getTime() ?? Date.now());
  if (waitedMs > env.DISPATCH_GIVE_UP_MS) {
    // Stop retrying: an order nobody could take for 2 hours needs a human (it shows in /api/support/delays).
    await recordOnce(order.id, "DISPATCH_STALLED", { waited_min: Math.round(waitedMs / 60_000) });
    return { result: "stalled", waitedMin: Math.round(waitedMs / 60_000) };
  }
  await recordOnce(order.id, "NO_RIDER_AVAILABLE", { max_radius_km: env.DISPATCH_MAX_RADIUS_KM, surge: surge.active });
  const delay = retryDelayMs(noRider);
  await enqueueDispatch(order.id, "retry_no_rider", delay, { readyAt: order.ready_at, noRider: noRider + 1 });
  return { result: "no_rider", retryInMs: delay, surge: surge.active };
}

/**
 * BATCHING: a rider already carrying an order (assigned, not yet picked up) from the same restaurant
 * (pickup within 0.5 km) whose drop is within 2 km of this drop can take both on one trip.
 * We prefer such a rider if they are at most 2 km further away than the nearest free rider.
 * Returns the candidate ids re-ordered, and which existing orders each batchable rider would combine with.
 */
async function rankCandidates(tx: PoolClient, order: OrderRow, candidates: string[], distance: Map<string, number>) {
  const batchWith = new Map<string, string[]>();
  if (candidates.length) {
    const { rows } = await tx.query<{ id: string; rider_id: string; pickup_lat: number; pickup_lng: number; delivery_lat: number; delivery_lng: number }>(
      `SELECT id, rider_id, pickup_lat, pickup_lng, delivery_lat, delivery_lng FROM orders
       WHERE rider_id = ANY($1::uuid[]) AND status = 'READY' AND id <> $2`,
      [candidates, order.id],
    );
    for (const o of rows) {
      const samePickup = haversineKm(o.pickup_lat, o.pickup_lng, order.pickup_lat, order.pickup_lng) <= env.BATCH_PICKUP_KM;
      const nearDrop = haversineKm(o.delivery_lat, o.delivery_lng, order.delivery_lat, order.delivery_lng) <= env.BATCH_DROP_KM;
      if (samePickup && nearDrop) batchWith.set(o.rider_id, [...(batchWith.get(o.rider_id) ?? []), o.id]);
    }
  }
  const score = (id: string) => (distance.get(id) ?? 99) - (batchWith.has(id) ? env.BATCH_MAX_EXTRA_KM : 0);
  const ranked = [...candidates].sort((a, b) => score(a) - score(b));
  return { ranked, batchWith };
}

async function tryOfferInTx(
  tx: PoolClient,
  orderId: string,
  nearby: NearbyRider[],
  radiusKm: number,
  surge: SurgeState,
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
  const { ranked, batchWith } = await rankCandidates(tx, order, nearby.map((n) => n.riderId).filter((id) => !tried.has(id)), distance);
  let candidates = ranked;

  // Try a few times: a rider can fill up between our read and our lock.
  for (let i = 0; i < 5 && candidates.length > 0; i++) {
    // Best-ranked rider whose current load + open offers is below capacity.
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
    const batchedWith = batchWith.get(riderId) ?? [];
    const offer = await offersRepo.insert(tx, { orderId, riderId, distanceKm, attempt, timeoutMs: env.OFFER_TIMEOUT_MS, batchedWith });
    await ordersRepo.addEvent(tx, {
      orderId,
      type: "OFFER_CREATED",
      data: {
        offer_id: offer.id,
        rider_id: riderId,
        distance_km: distanceKm,
        radius_km: radiusKm,
        attempt,
        ...(batchedWith.length ? { batched_with: batchedWith } : {}),
        ...(surge.active ? { surge: { demand: surge.demand, free_riders: surge.free_riders } } : {}),
      },
    });
    return { result: "offered", offerId: offer.id, riderId, distanceKm, expiresAt: offer.expires_at, batchedWith, surge: surge.active };
  }
  return { result: "none_free" };
}

/** Store an event only if it is not already the latest one (one per waiting period, not one every retry). */
async function recordOnce(orderId: string, type: string, data: Record<string, unknown>): Promise<void> {
  const { rows } = await pool.query<{ type: string }>("SELECT type FROM order_events WHERE order_id = $1 ORDER BY id DESC LIMIT 1", [orderId]);
  if (rows[0]?.type !== type) await ordersRepo.addEvent(pool, { orderId, type, data });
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
    const order = await ordersRepo.findByIdForUpdate(tx, offer.order_id); // lock order first (lock order rule)
    const closed = await offersRepo.closeIfPending(tx, offerId, "EXPIRED");
    if (closed) {
      await ordersRepo.addEvent(tx, { orderId: offer.order_id, type: "OFFER_EXPIRED", data: { offer_id: offerId, rider_id: offer.rider_id } });
    }
    return closed ? order : null;
  });
  if (!expired) return "not_pending";
  await enqueueDispatch(offer.order_id, "offer_expired", 0, { readyAt: expired.ready_at });
  return "expired";
}

async function scheduleOfferTimeoutAt(offerId: string, delayMs: number) {
  // No jobId here: the original timer job is still running, so a fixed id would be ignored.
  await getQueue().add("offer-timeout", { offerId }, { delay: Math.max(0, delayMs) + 250 });
}
