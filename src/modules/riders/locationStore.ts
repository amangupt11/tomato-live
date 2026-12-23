import { redis } from "../../lib/redis.js";

// Rider locations live only in Redis (they change every 5 seconds; Postgres would be too slow and costly).
//   riders:geo       GEO set   -> member = riderId, position = last lat/lng  (GEOADD / GEOSEARCH)
//   riders:lastseen  ZSET      -> member = riderId, score = last ping time (ms)  (offline detection)
//   rider:loc:<id>   HASH      -> lat, lng, ts, speed, heading (for tracking / ETA)
export const GEO_KEY = "riders:geo";
export const LASTSEEN_KEY = "riders:lastseen";
export const locKey = (riderId: string) => `rider:loc:${riderId}`;

export const OFFLINE_AFTER_MS = 60_000;

export interface RiderLocation {
  riderId: string;
  lat: number;
  lng: number;
  ts: number;
  speedKmh?: number;
  heading?: number;
}

/** Store one ping. One round trip (pipeline), O(log N) per write. */
export async function saveLocation(loc: RiderLocation): Promise<void> {
  const fields: Record<string, string> = { lat: String(loc.lat), lng: String(loc.lng), ts: String(loc.ts) };
  if (loc.speedKmh !== undefined) fields.speed = String(loc.speedKmh);
  if (loc.heading !== undefined) fields.heading = String(loc.heading);
  await redis
    .multi()
    .geoadd(GEO_KEY, loc.lng, loc.lat, loc.riderId) // note: GEOADD takes longitude first
    .zadd(LASTSEEN_KEY, loc.ts, loc.riderId)
    .hset(locKey(loc.riderId), fields)
    .pexpire(locKey(loc.riderId), 24 * 3600 * 1000)
    .exec();
}

/** Store many pings at once (used by the eval hook to place new riders). */
export async function saveLocations(locs: RiderLocation[]): Promise<void> {
  if (locs.length === 0) return;
  const m = redis.multi();
  for (const loc of locs) {
    m.geoadd(GEO_KEY, loc.lng, loc.lat, loc.riderId);
    m.zadd(LASTSEEN_KEY, loc.ts, loc.riderId);
    m.hset(locKey(loc.riderId), { lat: String(loc.lat), lng: String(loc.lng), ts: String(loc.ts) });
    m.pexpire(locKey(loc.riderId), 24 * 3600 * 1000);
  }
  await m.exec();
}

export async function getLocation(riderId: string): Promise<RiderLocation | null> {
  const h = await redis.hgetall(locKey(riderId));
  if (!h.lat || !h.lng) return null;
  return {
    riderId,
    lat: Number(h.lat),
    lng: Number(h.lng),
    ts: Number(h.ts),
    speedKmh: h.speed ? Number(h.speed) : undefined,
    heading: h.heading ? Number(h.heading) : undefined,
  };
}

export async function isOnline(riderId: string, now = Date.now()): Promise<boolean> {
  const score = await redis.zscore(LASTSEEN_KEY, riderId);
  return score !== null && now - Number(score) <= OFFLINE_AFTER_MS;
}
