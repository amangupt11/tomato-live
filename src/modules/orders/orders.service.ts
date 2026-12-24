import { createHash } from "node:crypto";
import { pool, withTransaction } from "../../db/pool.js";
import { domainEvents } from "../../lib/domainEvents.js";
import { AppError, Errors } from "../../utils/errors.js";
import type { AuthUser } from "../auth/auth.types.js";
import { usersRepo } from "../auth/auth.repository.js";
import { offersRepo } from "../dispatch/offers.repository.js";
import { DEMO_ITEM_PRICE, type CreateOrderInput } from "./orders.schemas.js";
import { idempotencyRepo, ordersRepo, restaurantsRepo, type OrderEventRow, type OrderRow } from "./orders.repository.js";
import { promisedMinutes } from "../tracking/eta.js";
import { liveView } from "../tracking/tracking.service.js";
import { getSurge } from "../dispatch/surge.js";
import { assertTransition, isParticipant, STATUS_TIMESTAMP, type OrderStatus } from "./stateMachine.js";

const round2 = (n: number) => Math.round(n * 100) / 100;

/** The public JSON shape of an order (always includes id, status and total). */
export function toOrderJson(o: OrderRow, events?: OrderEventRow[]) {
  return {
    id: o.id,
    status: o.status,
    total: Number(o.total),
    currency: o.currency,
    payment_status: o.payment_status,
    customer_id: o.customer_id,
    restaurant_id: o.restaurant_id,
    rider_id: o.rider_id,
    items: o.items,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    delivery: { lat: o.delivery_lat, lng: o.delivery_lng },
    cancel_reason: o.cancel_reason,
    created_at: o.created_at.toISOString(),
    updated_at: o.updated_at.toISOString(),
    paid_at: o.paid_at?.toISOString() ?? null,
    accepted_at: o.accepted_at?.toISOString() ?? null,
    ready_at: o.ready_at?.toISOString() ?? null,
    assigned_at: o.assigned_at?.toISOString() ?? null,
    picked_up_at: o.picked_up_at?.toISOString() ?? null,
    delivered_at: o.delivered_at?.toISOString() ?? null,
    cancelled_at: o.cancelled_at?.toISOString() ?? null,
    promised_at: o.promised_at?.toISOString() ?? null,
    ...(events
      ? {
          timeline: events.map((e) => ({
            type: e.type,
            from_status: e.from_status,
            to_status: e.to_status,
            actor_role: e.actor_role,
            data: e.data,
            at: e.created_at.toISOString(),
          })),
        }
      : {}),
  };
}

export type OrderJson = ReturnType<typeof toOrderJson>;

function hashRequest(input: CreateOrderInput): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

export const ordersService = {
  /**
   * Idempotent create.
   * 1. In one transaction we INSERT the (user, key) row with ON CONFLICT DO NOTHING.
   *    If another request with the same key is running, Postgres makes us WAIT on the unique index
   *    until it commits - so two parallel retries can never both create an order.
   * 2. If we claimed the key we create the order and save the response on the key row.
   * 3. If the key already existed: same body -> return the same order (no duplicate);
   *    different body -> 422, because reusing a key for a different request is a client bug.
   * Failed requests are not stored (the transaction rolls back), so the client can safely retry.
   */
  async create(user: AuthUser, input: CreateOrderInput, idempotencyKey: string): Promise<{ status: number; body: OrderJson; replayed: boolean }> {
    const requestHash = hashRequest(input);

    const created = await withTransaction(async (tx) => {
      const claimed = await idempotencyRepo.claim(tx, user.id, idempotencyKey, requestHash);
      if (!claimed) return null;

      const restaurant = await restaurantsRepo.findById(tx, input.restaurant_id);
      if (!restaurant) throw Errors.unprocessable("RESTAURANT_NOT_FOUND", "Restaurant does not exist");

      let delivery = input.delivery;
      if (!delivery) {
        const customer = await usersRepo.findById(tx, user.id);
        if (customer?.lat == null || customer?.lng == null) {
          throw Errors.badRequest("delivery {lat, lng} is required (no saved location for this customer)");
        }
        delivery = { lat: customer.lat, lng: customer.lng };
      }

      const surge = await getSurge(restaurant.lat, restaurant.lng);
      const surgeExtra = surge?.active ? surge.extra_minutes : 0;
      // No items and no total: one demo item (see DEMO_ITEM_PRICE), so every order has a real total to pay.
      const items = input.items?.length ? input.items : input.total === undefined ? [{ name: "item", price: DEMO_ITEM_PRICE, qty: 1 }] : [];
      // Server computes the total from items; the client total is used only when no items are sent.
      const total = items.length > 0 ? round2(items.reduce((sum, it) => sum + it.price * it.qty, 0)) : round2(input.total!);

      const order = await ordersRepo.insert(tx, {
        customerId: user.id,
        restaurantId: restaurant.id,
        items,
        total,
        pickup: { lat: restaurant.lat, lng: restaurant.lng },
        delivery,
        // During surge the promise includes the expected extra wait for a rider (honest promise).
        promisedMinutes: promisedMinutes({ lat: restaurant.lat, lng: restaurant.lng }, delivery) + surgeExtra,
      });
      await ordersRepo.addEvent(tx, { orderId: order.id, type: "ORDER_PLACED", to: "PLACED", actorRole: user.role, actorId: user.id, data: { total } });
      const body = toOrderJson(order);
      await idempotencyRepo.complete(tx, user.id, idempotencyKey, order.id, 201, body);
      return { order, body };
    });

    if (created) {
      domainEvents.emit("order.status_changed", { order: created.order, from: null, to: "PLACED", actorRole: user.role });
      return { status: 201, body: created.body, replayed: false };
    }

    // Key already used: replay.
    const existing = await idempotencyRepo.find(pool, user.id, idempotencyKey);
    if (!existing || !existing.order_id) throw new AppError(409, "IDEMPOTENCY_IN_PROGRESS", "A request with this key is still being processed");
    if (existing.request_hash !== requestHash) {
      throw Errors.unprocessable("IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was already used with a different request body");
    }
    const order = await ordersRepo.findById(pool, existing.order_id);
    if (!order) throw Errors.notFound("Order");
    return { status: existing.response_status ?? 201, body: toOrderJson(order), replayed: true };
  },

  async get(user: AuthUser, id: string) {
    const order = await ordersRepo.findById(pool, id);
    if (!order) throw Errors.notFound("Order");
    if (!isParticipant(order, user)) throw Errors.forbidden("This order does not belong to you");
    const [events, live] = await Promise.all([ordersRepo.events(pool, id), liveView(order)]);
    return { ...toOrderJson(order, events), eta: live.eta, rider_location: live.rider_location, is_late: live.is_late, minutes_late: live.minutes_late };
  },

  async list(user: AuthUser, limit = 50) {
    const rows = await ordersRepo.listFor(pool, user, limit);
    return rows.map((o) => toOrderJson(o));
  },

  /**
   * Change status. The row is locked (SELECT ... FOR UPDATE) for the whole transaction, so two
   * concurrent requests (e.g. "cancel" and "accept") are processed one after the other and the
   * second one sees the new status and is checked against it.
   */
  async changeStatus(user: AuthUser, id: string, to: OrderStatus, reason?: string) {
    const result = await withTransaction(async (tx) => {
      const order = await ordersRepo.findByIdForUpdate(tx, id);
      if (!order) throw Errors.notFound("Order");
      assertTransition(order, to, user);

      const extra: { cancelReason?: string; paymentStatus?: string } = {};
      if (to === "CANCELLED") {
        extra.cancelReason = reason ?? `cancelled by ${user.role}`;
        if (order.payment_status === "PAID") extra.paymentStatus = "REFUND_PENDING";
      }
      const updated = await ordersRepo.setStatus(tx, id, to, STATUS_TIMESTAMP[to], extra);

      // A cancelled order must not be accepted by anyone: close its open offer (same transaction, order already locked).
      if (to === "CANCELLED") await offersRepo.cancelPendingForOrder(tx, id);
      // Free the rider's slot when the order leaves their hands.
      if (order.rider_id && (to === "DELIVERED" || to === "CANCELLED")) {
        await tx.query("UPDATE riders SET active_orders = active_orders - 1 WHERE id = $1 AND active_orders > 0", [order.rider_id]);
      }
      await ordersRepo.addEvent(tx, {
        orderId: id,
        type: "STATUS_CHANGED",
        from: order.status,
        to,
        actorRole: user.role,
        actorId: user.id,
        data: reason ? { reason } : {},
      });
      return { updated, from: order.status };
    });

    domainEvents.emit("order.status_changed", { order: result.updated, from: result.from, to, actorRole: user.role });
    return toOrderJson(result.updated);
  },
};
