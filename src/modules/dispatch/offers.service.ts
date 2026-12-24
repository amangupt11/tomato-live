import { pool, withTransaction } from "../../db/pool.js";
import { domainEvents } from "../../lib/domainEvents.js";
import { AppError, Errors } from "../../utils/errors.js";
import type { AuthUser } from "../auth/auth.types.js";
import { ordersRepo, type OrderRow } from "../orders/orders.repository.js";
import { toOrderJson } from "../orders/orders.service.js";
import { offersRepo, type OfferRow } from "./offers.repository.js";
import { enqueueDispatch } from "./queue.js";

/** Only the rider themself may read or answer their offers. */
export function assertSelfRider(user: AuthUser, riderId: string, allowAdmin = false) {
  if (allowAdmin && user.role === "admin") return;
  if (user.role !== "rider") throw Errors.forbidden("Only riders can do this");
  if (user.id !== riderId) throw Errors.forbidden("You can only act for your own rider account");
}

export async function listOffers(user: AuthUser, riderId: string) {
  assertSelfRider(user, riderId, true);
  const rows = await offersRepo.pendingForRider(pool, riderId);
  return {
    offers: rows.map((r) => ({
      offer_id: r.offer_id,
      order_id: r.order_id,
      expires_at: r.expires_at.toISOString(),
      expires_in_s: Math.max(0, Math.round((r.expires_at.getTime() - Date.now()) / 1000)),
      distance_km: r.distance_km,
      batched_with: r.batched_with ?? [], // other orders from the same restaurant this rider already carries
      total: Number(r.total),
      restaurant_id: r.restaurant_id,
      pickup: { lat: r.pickup_lat, lng: r.pickup_lng },
      delivery: { lat: r.delivery_lat, lng: r.delivery_lng },
    })),
  };
}

/** Errors that must be returned AFTER committing a small change (e.g. marking a late offer EXPIRED). */
type TxOutcome<T> = { ok: true; value: T } | { ok: false; error: AppError; redispatch?: boolean };

async function loadOwnOffer(riderId: string, offerId: string): Promise<OfferRow> {
  const offer = await offersRepo.findById(pool, offerId);
  // Same answer for "does not exist" and "not yours": do not reveal other riders' offers.
  if (!offer || offer.rider_id !== riderId) throw new AppError(404, "OFFER_NOT_FOUND", "Offer not found");
  return offer;
}

/**
 * ACCEPT — the heart of "never two riders for one order, never more than capacity".
 * One transaction, locks in the fixed order (order -> offer -> rider), and every write is conditional:
 *   1. lock the order row (FOR UPDATE)            -> no other accept/cancel/dispatch for this order runs now
 *   2. offer must be PENDING and expires_at > now -> a late accept gets 409 OFFER_EXPIRED, nothing assigned
 *   3. order must be READY with no rider          -> never two riders for one order
 *   4. UPDATE riders ... WHERE active_orders < capacity -> never more than capacity
 *   5. set offer ACCEPTED, set order.rider_id
 * Backups in the database itself: a unique index allows only one ACCEPTED offer per order,
 * and a CHECK constraint keeps active_orders <= capacity.
 * Accepting the same offer twice returns the same result (safe retries from a flaky phone network).
 */
export async function acceptOffer(user: AuthUser, riderId: string, offerId: string) {
  assertSelfRider(user, riderId);
  const known = await loadOwnOffer(riderId, offerId);

  const outcome = await withTransaction<TxOutcome<{ order: OrderRow; replay: boolean }>>(async (tx) => {
    const order = await ordersRepo.findByIdForUpdate(tx, known.order_id);
    if (!order) return { ok: false, error: Errors.notFound("Order") };

    const { rows } = await tx.query<OfferRow & { is_expired: boolean }>(
      "SELECT *, expires_at <= now() AS is_expired FROM offers WHERE id = $1 FOR UPDATE",
      [offerId],
    );
    const offer = rows[0]!;

    if (offer.status === "ACCEPTED") return { ok: true, value: { order, replay: true } };
    if (offer.status === "EXPIRED" || (offer.status === "PENDING" && offer.is_expired)) {
      if (offer.status === "PENDING") {
        await offersRepo.closeIfPending(tx, offerId, "EXPIRED");
        await ordersRepo.addEvent(tx, { orderId: order.id, type: "OFFER_EXPIRED", data: { offer_id: offerId, rider_id: riderId, late_accept: true } });
      }
      return {
        ok: false,
        redispatch: offer.status === "PENDING",
        error: new AppError(409, "OFFER_EXPIRED", "This offer expired before it was accepted; the order has moved on to another rider", {
          expired_at: offer.expires_at.toISOString(),
        }),
      };
    }
    if (offer.status !== "PENDING") {
      return { ok: false, error: new AppError(409, "OFFER_NOT_PENDING", `This offer is already ${offer.status}`) };
    }
    if (order.status !== "READY" || order.rider_id) {
      await offersRepo.closeIfPending(tx, offerId, "CANCELLED");
      return { ok: false, error: new AppError(409, "ORDER_NOT_AVAILABLE", `Order is ${order.status}${order.rider_id ? " and already assigned" : ""}`) };
    }

    const cap = await tx.query(
      "UPDATE riders SET active_orders = active_orders + 1 WHERE id = $1 AND active_orders < capacity RETURNING active_orders, capacity",
      [riderId],
    );
    if (cap.rowCount === 0) {
      await offersRepo.closeIfPending(tx, offerId, "CANCELLED");
      await ordersRepo.addEvent(tx, { orderId: order.id, type: "OFFER_CANCELLED", data: { offer_id: offerId, rider_id: riderId, reason: "rider_at_capacity" } });
      return { ok: false, redispatch: true, error: new AppError(409, "RIDER_AT_CAPACITY", "You are already carrying the maximum number of orders") };
    }

    await tx.query("UPDATE offers SET status = 'ACCEPTED', responded_at = now() WHERE id = $1", [offerId]);
    const { rows: updated } = await tx.query<OrderRow>(
      "UPDATE orders SET rider_id = $2, assigned_at = now(), updated_at = now() WHERE id = $1 AND rider_id IS NULL RETURNING *",
      [order.id, riderId],
    );
    await ordersRepo.addEvent(tx, {
      orderId: order.id,
      type: "RIDER_ASSIGNED",
      actorRole: "rider",
      actorId: riderId,
      data: { offer_id: offerId, rider_id: riderId, rider_load: cap.rows[0].active_orders, capacity: cap.rows[0].capacity },
    });
    return { ok: true, value: { order: updated[0]!, replay: false } };
  });

  if (!outcome.ok) {
    if (outcome.redispatch) await enqueueDispatch(known.order_id, "offer_failed");
    throw outcome.error;
  }
  const { order, replay } = outcome.value;
  if (!replay) domainEvents.emit("order.assigned", { order, riderId, offerId });
  return { offer_id: offerId, order_id: order.id, status: "ACCEPTED" as const, order: toOrderJson(order) };
}

/** REJECT — the rider says no; the order moves on to the next rider immediately (no 30 s wait). */
export async function rejectOffer(user: AuthUser, riderId: string, offerId: string, reason?: string) {
  assertSelfRider(user, riderId);
  const known = await loadOwnOffer(riderId, offerId);

  const outcome = await withTransaction<TxOutcome<OfferRow>>(async (tx) => {
    await ordersRepo.findByIdForUpdate(tx, known.order_id);
    const { rows } = await tx.query<OfferRow & { is_expired: boolean }>(
      "SELECT *, expires_at <= now() AS is_expired FROM offers WHERE id = $1 FOR UPDATE",
      [offerId],
    );
    const offer = rows[0]!;
    if (offer.status === "REJECTED") return { ok: true, value: offer };
    if (offer.status !== "PENDING") return { ok: false, error: new AppError(409, "OFFER_NOT_PENDING", `This offer is already ${offer.status}`) };
    const closed = await offersRepo.closeIfPending(tx, offerId, offer.is_expired ? "EXPIRED" : "REJECTED");
    await ordersRepo.addEvent(tx, {
      orderId: known.order_id,
      type: offer.is_expired ? "OFFER_EXPIRED" : "OFFER_REJECTED",
      actorRole: "rider",
      actorId: riderId,
      data: { offer_id: offerId, rider_id: riderId, ...(reason ? { reason } : {}) },
    });
    return { ok: true, value: closed! };
  });

  if (!outcome.ok) throw outcome.error;
  await enqueueDispatch(known.order_id, "offer_rejected");
  return { offer_id: offerId, order_id: known.order_id, status: outcome.value.status };
}
