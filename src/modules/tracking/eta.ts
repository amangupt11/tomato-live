import { env } from "../../config/env.js";
import { haversineKm } from "../../utils/geo.js";

type Point = { lat: number; lng: number };

export interface EtaInput {
  status: string;
  pickup: Point;
  delivery: Point;
  rider?: (Point & { speedKmh?: number }) | null;
  acceptedAt?: Date | null;
  readyAt?: Date | null;
  /** Extra expected wait for a rider during surge (minutes). Only affects stages before a rider is assigned. */
  surgeExtraMin?: number;
  now?: number;
}

export interface Eta {
  eta_at: string | null;
  minutes: number | null;
  stage: "PREPARING" | "WAITING_FOR_RIDER" | "RIDER_TO_RESTAURANT" | "ON_THE_WAY" | "DELIVERED" | "CANCELLED";
  remaining_km: number | null;
  method: string;
  surge_extra_min?: number;
}

/**
 * Simple, explainable ETA with no external map service:
 *   road distance ≈ straight-line (haversine) distance × 1.3   (roads are not straight)
 *   speed = rider's reported speed, kept between 10 and 40 km/h; 20 km/h if unknown
 * Stages:
 *   PLACED/ACCEPTED   : remaining cooking time (15 min from acceptance) + ~5 min to get a rider + restaurant→customer
 *   READY, no rider   : ~5 min to get a rider + restaurant→customer
 *   READY, rider set  : rider→restaurant + restaurant→customer
 *   PICKED_UP         : rider→customer
 * It updates on every rider ping and every status change.
 */
export function speedFor(speedKmh?: number): number {
  if (speedKmh === undefined || !Number.isFinite(speedKmh) || speedKmh < 3) return env.ETA_DEFAULT_SPEED_KMH; // standing still at a light
  return Math.min(40, Math.max(10, speedKmh));
}

export const roadKm = (a: Point, b: Point) => haversineKm(a.lat, a.lng, b.lat, b.lng) * env.ETA_ROAD_FACTOR;
const minutesFor = (km: number, speedKmh: number) => (km / speedKmh) * 60;
const RIDER_ASSIGN_MIN = 5;

export function computeEta(input: EtaInput): Eta {
  const now = input.now ?? Date.now();
  const make = (stage: Eta["stage"], minutes: number, km: number): Eta => ({
    eta_at: new Date(now + minutes * 60_000).toISOString(),
    minutes: Math.max(1, Math.round(minutes)),
    stage,
    remaining_km: Math.round(km * 100) / 100,
    method: `haversine x ${env.ETA_ROAD_FACTOR} road factor at ${input.rider?.speedKmh !== undefined ? "rider speed (10-40 km/h)" : `${env.ETA_DEFAULT_SPEED_KMH} km/h`}`,
  });
  const leg = roadKm(input.pickup, input.delivery);
  const speed = speedFor(input.rider?.speedKmh);
  const surge = Math.max(0, input.surgeExtraMin ?? 0);
  const withSurge = (e: Eta): Eta => (surge > 0 ? { ...make(e.stage, (e.minutes ?? 0) + surge, e.remaining_km ?? 0), surge_extra_min: surge } : e);

  switch (input.status) {
    case "DELIVERED":
      return { eta_at: null, minutes: 0, stage: "DELIVERED", remaining_km: 0, method: "delivered" };
    case "CANCELLED":
      return { eta_at: null, minutes: null, stage: "CANCELLED", remaining_km: null, method: "cancelled" };
    case "PICKED_UP": {
      if (!input.rider) return make("ON_THE_WAY", minutesFor(leg, speed), leg);
      const km = roadKm(input.rider, input.delivery);
      return make("ON_THE_WAY", minutesFor(km, speed), km);
    }
    case "READY": {
      if (!input.rider) return withSurge(make("WAITING_FOR_RIDER", RIDER_ASSIGN_MIN + minutesFor(leg, speed), leg));
      const toRestaurant = roadKm(input.rider, input.pickup);
      return make("RIDER_TO_RESTAURANT", minutesFor(toRestaurant + leg, speed), toRestaurant + leg);
    }
    default: {
      // PLACED / ACCEPTED: food is not ready yet
      const cookStart = input.acceptedAt?.getTime() ?? now;
      const cookLeft = Math.max(0, cookStart + env.PREP_MINUTES * 60_000 - now) / 60_000;
      return withSurge(make("PREPARING", cookLeft + RIDER_ASSIGN_MIN + minutesFor(leg, speed), leg));
    }
  }
}

/** Promised delivery time, fixed when the order is placed: cooking + travel + buffer. */
export function promisedMinutes(pickup: Point, delivery: Point): number {
  return env.PREP_MINUTES + minutesFor(roadKm(pickup, delivery), env.ETA_DEFAULT_SPEED_KMH) + env.PROMISE_BUFFER_MINUTES;
}
