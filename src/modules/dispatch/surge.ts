import { env } from "../../config/env.js";
import { pool } from "../../db/pool.js";
import { redis } from "../../lib/redis.js";
import { haversineKm } from "../../utils/geo.js";
import type { NearbyRider } from "../riders/locationStore.js";

/**
 * SURGE = more orders waiting for a rider than free riders nearby.
 * Measured by the dispatch worker each time it runs, per ~5 km grid cell, and kept in Redis for 2 minutes.
 * Effects:
 *   - dispatch searches the wide radius straight away (no time lost on the small radius)
 *   - older orders are served first (queue priority by ready time)
 *   - ETA and the promised time of NEW orders include the expected extra wait, so customers are told the truth
 */
export interface SurgeState {
  active: boolean;
  demand: number; // READY orders without a rider in the area
  free_riders: number; // online riders with a free slot in the area
  ratio: number;
  extra_minutes: number;
  updated_at: string;
}

const CELL_DEG = 0.05; // ~5.5 km
export const cellOf = (lat: number, lng: number) => `${(Math.round(lat / CELL_DEG) * CELL_DEG).toFixed(2)}:${(Math.round(lng / CELL_DEG) * CELL_DEG).toFixed(2)}`;
const key = (cell: string) => `surge:${cell}`;
const TTL_MS = 120_000;

export function surgeFrom(demand: number, freeRiders: number): Omit<SurgeState, "updated_at"> {
  const active = demand >= env.SURGE_MIN_DEMAND && demand > freeRiders;
  const ratio = Math.round((demand / Math.max(1, freeRiders)) * 100) / 100;
  // about 5 extra minutes for every "one more waiting order per free rider", between 5 and the cap
  const extra = active ? Math.min(env.SURGE_MAX_EXTRA_MINUTES, Math.max(5, Math.ceil(((demand - freeRiders) / Math.max(1, freeRiders)) * 5))) : 0;
  return { active, demand, free_riders: freeRiders, ratio, extra_minutes: extra };
}

/** Count demand and free supply around a pickup point. `nearby` = online riders within the max radius (from Redis). */
export async function measureSurge(pickup: { lat: number; lng: number }, nearby: NearbyRider[]): Promise<SurgeState> {
  const r = env.DISPATCH_MAX_RADIUS_KM;
  const dLat = r / 111.2;
  const dLng = r / (111.2 * Math.cos((pickup.lat * Math.PI) / 180));
  const [{ rows: waiting }, { rows: free }] = await Promise.all([
    pool.query<{ pickup_lat: number; pickup_lng: number }>(
      `SELECT pickup_lat, pickup_lng FROM orders
       WHERE status = 'READY' AND rider_id IS NULL
         AND pickup_lat BETWEEN $1 AND $2 AND pickup_lng BETWEEN $3 AND $4`,
      [pickup.lat - dLat, pickup.lat + dLat, pickup.lng - dLng, pickup.lng + dLng],
    ),
    nearby.length
      ? pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM riders r WHERE r.id = ANY($1::uuid[])
             AND r.active_orders + (SELECT count(*) FROM offers f WHERE f.rider_id = r.id AND f.status = 'PENDING' AND f.expires_at > now()) < r.capacity`,
          [nearby.map((n) => n.riderId)],
        )
      : Promise.resolve({ rows: [{ n: 0 }] }),
  ]);
  const demand = waiting.filter((o) => haversineKm(o.pickup_lat, o.pickup_lng, pickup.lat, pickup.lng) <= r).length;
  const state: SurgeState = { ...surgeFrom(demand, free[0]!.n), updated_at: new Date().toISOString() };
  await redis.set(key(cellOf(pickup.lat, pickup.lng)), JSON.stringify(state), "PX", TTL_MS);
  return state;
}

/** Latest surge state for a point (no state = no surge). Redis only. */
export async function getSurge(lat: number, lng: number): Promise<SurgeState | null> {
  const raw = await redis.get(key(cellOf(lat, lng)));
  return raw ? (JSON.parse(raw) as SurgeState) : null;
}
