import { redis } from "../../lib/redis.js";

/*
 * Small Redis bookkeeping so a rider's location ping can update customers WITHOUT touching Postgres:
 *   rider:orders:<riderId>  SET   -> ids of orders this rider is carrying right now
 *   track:meta:<orderId>    HASH  -> what the ETA needs (status, pickup, delivery)
 *   track:<orderId>         pub/sub channel the SSE gateway listens on
 * Postgres stays the truth: if Redis is wiped, the reconciler rebuilds these from the orders table.
 */
export const riderOrdersKey = (riderId: string) => `rider:orders:${riderId}`;
export const metaKey = (orderId: string) => `track:meta:${orderId}`;
export const channel = (orderId: string) => `track:${orderId}`;

export interface TrackMeta {
  orderId: string;
  status: string;
  riderId: string;
  pickup: { lat: number; lng: number };
  delivery: { lat: number; lng: number };
}

const TTL_MS = 6 * 3600 * 1000;

export async function rememberActiveDelivery(m: TrackMeta): Promise<void> {
  await redis
    .multi()
    .sadd(riderOrdersKey(m.riderId), m.orderId)
    .pexpire(riderOrdersKey(m.riderId), TTL_MS)
    .hset(metaKey(m.orderId), {
      status: m.status,
      rider_id: m.riderId,
      pickup_lat: String(m.pickup.lat),
      pickup_lng: String(m.pickup.lng),
      delivery_lat: String(m.delivery.lat),
      delivery_lng: String(m.delivery.lng),
    })
    .pexpire(metaKey(m.orderId), TTL_MS)
    .exec();
}

export async function updateStatus(orderId: string, status: string): Promise<void> {
  await redis.hset(metaKey(orderId), "status", status);
}

export async function forgetDelivery(orderId: string, riderId: string | null): Promise<void> {
  const m = redis.multi().del(metaKey(orderId));
  if (riderId) m.srem(riderOrdersKey(riderId), orderId);
  await m.exec();
}

/** Orders a rider carries, with their tracking metadata, in two round trips. */
export async function activeDeliveriesOf(riderId: string): Promise<TrackMeta[]> {
  const ids = await redis.smembers(riderOrdersKey(riderId));
  if (ids.length === 0) return [];
  const p = redis.pipeline();
  ids.forEach((id) => p.hgetall(metaKey(id)));
  const res = (await p.exec()) ?? [];
  const out: TrackMeta[] = [];
  res.forEach(([err, h], i) => {
    const m = h as Record<string, string>;
    if (err || !m?.status) return;
    out.push({
      orderId: ids[i]!,
      status: m.status,
      riderId,
      pickup: { lat: Number(m.pickup_lat), lng: Number(m.pickup_lng) },
      delivery: { lat: Number(m.delivery_lat), lng: Number(m.delivery_lng) },
    });
  });
  return out;
}

export async function publish(orderId: string, event: string, data: Record<string, unknown>): Promise<void> {
  await redis.publish(channel(orderId), JSON.stringify({ event, data }));
}
