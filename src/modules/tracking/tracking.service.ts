import { pool } from "../../db/pool.js";
import { domainEvents } from "../../lib/domainEvents.js";
import { logger } from "../../utils/logger.js";
import type { OrderRow } from "../orders/orders.repository.js";
import { getLocation, type RiderLocation } from "../riders/locationStore.js";
import { getSurge } from "../dispatch/surge.js";
import { computeEta, type Eta } from "./eta.js";
import { activeDeliveriesOf, forgetDelivery, publish, rememberActiveDelivery, updateStatus } from "./trackingStore.js";

export function etaForOrder(o: OrderRow, rider: RiderLocation | null, now = Date.now(), surgeExtraMin = 0): Eta {
  return computeEta({
    surgeExtraMin,
    status: o.status,
    pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
    delivery: { lat: o.delivery_lat, lng: o.delivery_lng },
    rider: rider && o.rider_id ? { lat: rider.lat, lng: rider.lng, speedKmh: rider.speedKmh } : null,
    acceptedAt: o.accepted_at,
    now,
  });
}

/** Everything a customer sees about delivery progress, from real data. Used by SSE snapshot, GET order and AI support. */
export async function liveView(o: OrderRow) {
  const [rider, surge] = await Promise.all([o.rider_id ? getLocation(o.rider_id) : Promise.resolve(null), getSurge(o.pickup_lat, o.pickup_lng)]);
  const now = Date.now();
  const eta = etaForOrder(o, rider, now, !o.rider_id && surge?.active ? surge.extra_minutes : 0);
  const late = o.promised_at && !["DELIVERED", "CANCELLED"].includes(o.status) ? now > o.promised_at.getTime() : false;
  const deliveredLate = o.status === "DELIVERED" && o.promised_at && o.delivered_at ? o.delivered_at > o.promised_at : false;
  return {
    order_id: o.id,
    status: o.status,
    rider_id: o.rider_id,
    rider_location: rider && o.rider_id ? { lat: rider.lat, lng: rider.lng, at: new Date(rider.ts).toISOString(), ...(rider.heading !== undefined ? { heading: rider.heading } : {}) } : null,
    eta,
    promised_at: o.promised_at?.toISOString() ?? null,
    surge: surge?.active ? { active: true, extra_minutes: surge.extra_minutes, waiting_orders: surge.demand, free_riders: surge.free_riders } : { active: false },
    is_late: Boolean(late || deliveredLate),
    minutes_late: o.promised_at && (late || deliveredLate)
      ? Math.round(((o.status === "DELIVERED" ? o.delivered_at!.getTime() : now) - o.promised_at.getTime()) / 60_000)
      : 0,
  };
}

/**
 * Called on every rider ping (after the location is saved). Redis only:
 * for each order this rider carries, recompute the ETA and publish a "location" event.
 */
export async function onRiderLocation(loc: RiderLocation): Promise<void> {
  const deliveries = await activeDeliveriesOf(loc.riderId);
  for (const d of deliveries) {
    const eta = computeEta({ status: d.status, pickup: d.pickup, delivery: d.delivery, rider: { lat: loc.lat, lng: loc.lng, speedKmh: loc.speedKmh } });
    await publish(d.orderId, "location", {
      order_id: d.orderId,
      rider_id: loc.riderId,
      lat: loc.lat,
      lng: loc.lng,
      ...(loc.heading !== undefined ? { heading: loc.heading } : {}),
      ...(loc.speedKmh !== undefined ? { speed_kmh: loc.speedKmh } : {}),
      at: new Date(loc.ts).toISOString(),
      eta,
    });
  }
}

async function publishStatus(order: OrderRow, event = "status") {
  const view = await liveView(order);
  await publish(order.id, event, { ...view, at: order.updated_at.toISOString() });
}

/** Rebuild Redis tracking data from Postgres (startup / after Redis lost its data). */
export async function rebuildTracking(): Promise<number> {
  const { rows } = await pool.query<OrderRow>("SELECT * FROM orders WHERE rider_id IS NOT NULL AND status IN ('READY', 'PICKED_UP')");
  for (const o of rows) {
    await rememberActiveDelivery({
      orderId: o.id,
      status: o.status,
      riderId: o.rider_id!,
      pickup: { lat: o.pickup_lat, lng: o.pickup_lng },
      delivery: { lat: o.delivery_lat, lng: o.delivery_lng },
    });
  }
  return rows.length;
}

let registered = false;

/** Wiring: domain events (after commit) -> Redis pub/sub -> SSE clients on any instance. */
export function registerTrackingListeners() {
  if (registered) return;
  registered = true;

  domainEvents.on("order.status_changed", async ({ order, to }) => {
    if (order.rider_id && (to === "PICKED_UP" || to === "READY")) await updateStatus(order.id, to);
    if (to === "DELIVERED" || to === "CANCELLED") await forgetDelivery(order.id, order.rider_id);
    await publishStatus(order);
  });

  domainEvents.on("order.assigned", async ({ order, riderId }) => {
    await rememberActiveDelivery({
      orderId: order.id,
      status: order.status,
      riderId,
      pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
      delivery: { lat: order.delivery_lat, lng: order.delivery_lng },
    });
    await publishStatus(order, "rider_assigned");
  });

  domainEvents.on("order.payment_succeeded", async ({ order }) => {
    await publishStatus(order, "payment");
  });

  logger.debug("tracking listeners registered");
}
