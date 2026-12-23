import { z } from "../../docs/zod.js";
import { ORDER_STATUSES } from "./stateMachine.js";

export const LatLng = z
  .object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  })
  .openapi("LatLng");

const Item = z.object({
  name: z.string().trim().min(1).max(200).default("item"),
  price: z.number().nonnegative().max(1_000_000),
  qty: z.number().int().min(1).max(100).default(1),
});

type Raw = Record<string, unknown>;
const isObj = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);

/** Accept {lat,lng} or {latitude,longitude}. */
function normalizePoint(v: unknown): unknown {
  if (!isObj(v)) return v;
  return { lat: v.lat ?? v.latitude, lng: v.lng ?? v.lon ?? v.longitude };
}

/**
 * The brief does not fix the request body for POST /api/orders, so we accept the common spellings
 * (snake_case or camelCase, "qty" or "quantity", "delivery" or "dropoff", "total" or "amount")
 * and convert them to one canonical shape before validating. The canonical shape is what /docs shows.
 */
function normalizeCreateOrder(raw: unknown): unknown {
  if (!isObj(raw)) return raw;
  const items = Array.isArray(raw.items)
    ? raw.items.map((it) =>
        isObj(it)
          ? { name: it.name ?? it.item_name ?? it.title, price: it.price ?? it.unit_price ?? it.unitPrice, qty: it.qty ?? it.quantity }
          : it,
      )
    : raw.items;
  const deliveryRaw =
    raw.delivery ??
    raw.dropoff ??
    raw.delivery_location ??
    raw.deliveryLocation ??
    raw.drop ??
    (raw.lat !== undefined && raw.lng !== undefined ? { lat: raw.lat, lng: raw.lng } : undefined);
  return {
    restaurant_id: raw.restaurant_id ?? raw.restaurantId,
    items,
    total: raw.total ?? raw.amount,
    delivery: deliveryRaw === undefined ? undefined : normalizePoint(deliveryRaw),
  };
}

const CanonicalCreateOrder = z
  .object({
    restaurant_id: z.uuid(),
    items: z.array(Item).max(50).optional(),
    total: z.number().nonnegative().max(10_000_000).optional(),
    delivery: LatLng.optional(),
  })
  .refine((b) => (b.items && b.items.length > 0) || b.total !== undefined, {
    message: "Provide items (with price) or total",
    path: ["items"],
  });

export const CreateOrderBody = z.preprocess(normalizeCreateOrder, CanonicalCreateOrder);
export type CreateOrderInput = z.infer<typeof CanonicalCreateOrder>;

/** For /docs only (the preprocess wrapper is not documentable). */
export const CreateOrderDoc = z
  .object({
    restaurant_id: z.uuid(),
    items: z.array(Item).optional().openapi({ example: [{ name: "Paneer Tikka", price: 249, qty: 2 }] }),
    total: z.number().optional().openapi({ description: "Used only when items are not given" }),
    delivery: LatLng.optional().openapi({ description: "Defaults to the customer's saved location" }),
  })
  .openapi("CreateOrderBody");

export const IdempotencyKeyHeader = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[\x21-\x7e]+$/, "Idempotency-Key must be printable ASCII without spaces");

export const StatusBody = z
  .preprocess(
    (raw) => (isObj(raw) ? { status: typeof raw.status === "string" ? raw.status.toUpperCase() : raw.status ?? raw.to, reason: raw.reason } : raw),
    z.object({
      status: z.enum(ORDER_STATUSES),
      reason: z.string().trim().max(500).optional(),
    }),
  );

export const StatusBodyDoc = z
  .object({ status: z.enum(ORDER_STATUSES), reason: z.string().optional() })
  .openapi("StatusBody");

export const OrderIdParams = z.object({ id: z.uuid() });

export const OrderSchema = z
  .object({
    id: z.uuid(),
    status: z.enum(ORDER_STATUSES),
    total: z.number(),
    currency: z.string(),
    payment_status: z.enum(["PENDING", "PAID", "REFUND_PENDING"]),
    customer_id: z.uuid(),
    restaurant_id: z.uuid(),
    rider_id: z.uuid().nullable(),
    items: z.array(Item),
    pickup: LatLng,
    delivery: LatLng,
    cancel_reason: z.string().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
    timeline: z
      .array(z.object({ type: z.string(), from_status: z.string().nullable(), to_status: z.string().nullable(), actor_role: z.string().nullable(), at: z.string() }))
      .optional(),
  })
  .openapi("Order");
