import { z } from "../../docs/zod.js";

type Raw = Record<string, unknown>;
const isObj = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);

/** Optional GPS extras: an impossible value (GPS glitch) is ignored instead of rejecting the whole ping. */
const plausible = (v: unknown, min: number, max: number) => (typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? v : undefined);

/** Accepts {lat,lng} or {latitude,longitude}; optional speed/heading. lat/lng are required and strictly validated. */
export const LocationBody = z.preprocess(
  (raw) =>
    isObj(raw)
      ? {
          lat: raw.lat ?? raw.latitude,
          lng: raw.lng ?? raw.lon ?? raw.longitude,
          speed_kmh: plausible(raw.speed_kmh ?? raw.speed, 0, 200),
          heading: plausible(raw.heading ?? raw.bearing, 0, 360),
        }
      : raw,
  z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
    speed_kmh: z.number().min(0).max(200).optional(),
    heading: z.number().min(0).max(360).optional(),
  }),
);

export const LocationBodyDoc = z
  .object({
    lat: z.number().openapi({ example: 12.9716 }),
    lng: z.number().openapi({ example: 77.5946 }),
    speed_kmh: z.number().optional(),
    heading: z.number().optional(),
  })
  .openapi("LocationBody");

export const RiderIdParams = z.object({ id: z.uuid() });
export const OfferParams = z.object({ id: z.uuid(), offerId: z.uuid() });
export const RejectBody = z.object({ reason: z.string().trim().max(300).optional() }).default({});

export const OfferSchema = z
  .object({
    offer_id: z.uuid(),
    order_id: z.uuid(),
    expires_at: z.string(),
    expires_in_s: z.number(),
    distance_km: z.number().nullable(),
    batched_with: z.array(z.uuid()).openapi({ description: "Batching: orders from the same restaurant you already carry" }),
    total: z.number(),
    restaurant_id: z.uuid(),
    pickup: z.object({ lat: z.number(), lng: z.number() }),
    delivery: z.object({ lat: z.number(), lng: z.number() }),
  })
  .openapi("Offer");

export const RiderStatusSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    capacity: z.number(),
    active_orders: z.number(),
    pending_offers: z.number(),
    online: z.boolean(),
    last_seen_at: z.string().nullable(),
    seconds_since_last_ping: z.number().nullable(),
    offline_after_s: z.number(),
    location: z.object({ lat: z.number(), lng: z.number(), speed_kmh: z.number().optional(), heading: z.number().optional() }).nullable(),
  })
  .openapi("RiderStatus");
