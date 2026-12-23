import { pool } from "../../db/pool.js";
import { Errors } from "../../utils/errors.js";
import type { AuthUser } from "../auth/auth.types.js";
import { assertSelfRider } from "../dispatch/offers.service.js";
import { onRiderLocation } from "../tracking/tracking.service.js";
import { getLocation, isOnlineAt, lastSeen, OFFLINE_AFTER_MS, saveLocation } from "./locationStore.js";

export const ridersService = {
  /**
   * Location ping (every 5 s per rider). Writes ONLY to Redis, in one round trip:
   * no Postgres query at all, so 100 riders = ~20 writes/second costs almost nothing.
   * The rider's identity comes from the signed JWT, so we don't need a database lookup to trust it.
   * The server's clock is used for "last seen", so a phone with a wrong clock can't fake being online.
   */
  async ingestLocation(user: AuthUser, riderId: string, body: { lat: number; lng: number; speed_kmh?: number; heading?: number }) {
    assertSelfRider(user, riderId);
    const ts = Date.now();
    const loc = { riderId, lat: body.lat, lng: body.lng, ts, speedKmh: body.speed_kmh, heading: body.heading };
    await saveLocation(loc);
    await onRiderLocation(loc); // push location + new ETA to customers tracking this rider's orders (Redis pub/sub)
    return { rider_id: riderId, online: true, received_at: new Date(ts).toISOString() };
  },

  async status(user: AuthUser, riderId: string) {
    assertSelfRider(user, riderId, true);
    const { rows } = await pool.query<{ id: string; name: string; capacity: number; active_orders: number; pending_offers: number }>(
      `SELECT r.id, u.name, r.capacity, r.active_orders,
              (SELECT count(*)::int FROM offers f WHERE f.rider_id = r.id AND f.status = 'PENDING' AND f.expires_at > now()) AS pending_offers
       FROM riders r JOIN users u ON u.id = r.id WHERE r.id = $1`,
      [riderId],
    );
    const rider = rows[0];
    if (!rider) throw Errors.notFound("Rider");
    const [seen, loc] = await Promise.all([lastSeen(riderId), getLocation(riderId)]);
    const now = Date.now();
    return {
      ...rider,
      online: isOnlineAt(seen, now),
      last_seen_at: seen ? new Date(seen).toISOString() : null,
      seconds_since_last_ping: seen ? Math.round((now - seen) / 1000) : null,
      offline_after_s: OFFLINE_AFTER_MS / 1000,
      location: loc ? { lat: loc.lat, lng: loc.lng, ...(loc.speedKmh !== undefined ? { speed_kmh: loc.speedKmh } : {}), ...(loc.heading !== undefined ? { heading: loc.heading } : {}) } : null,
    };
  },
};
