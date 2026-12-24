import { randomUUID } from "node:crypto";
import request from "supertest";
import { createApp } from "../src/app.js";
import { pool } from "../src/db/pool.js";
import { sign } from "../src/modules/payments/signature.js";

export const app = createApp();
export const api = () => request(app);

export const NEAR = { lat: 12.9716, lng: 77.5946 };

export async function makeActors(
  n: { riders?: number; restaurants?: number; customers?: number; capacity?: number; near?: { lat: number; lng: number } } = {},
) {
  const res = await api()
    .post("/api/eval/actors")
    .send({ riders: n.riders ?? 1, restaurants: n.restaurants ?? 1, customers: n.customers ?? 1, near: n.near ?? NEAR, rider_capacity: n.capacity ?? 2 });
  if (res.status !== 201) throw new Error(`eval actors failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as {
    riders: { id: string; token: string; capacity: number }[];
    restaurants: { id: string; token: string }[];
    customers: { id: string; token: string }[];
  };
}

export const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

export async function placeOrder(customerToken: string, restaurantId: string, key = randomUUID()) {
  return api()
    .post("/api/orders")
    .set(auth(customerToken))
    .set("Idempotency-Key", key)
    .send({ restaurant_id: restaurantId, items: [{ name: "Dosa", price: 120, qty: 2 }], delivery: { lat: NEAR.lat + 0.01, lng: NEAR.lng } });
}

/** Until the payment webhook exists (Day 3), tests mark orders paid directly. */
export async function markPaid(orderId: string) {
  await pool.query("UPDATE orders SET payment_status = 'PAID', paid_at = now() WHERE id = $1", [orderId]);
}

/**
 * A fresh random "city" per test, so riders from one test never get another test's orders.
 * (Random, not a counter: each test file runs in its own process, so a counter would repeat
 * the same cities across files.) Area ~2,200 km x 1,600 km: two tests landing within 20 km is very unlikely.
 */
export function newCity() {
  return { lat: 10 + Math.random() * 20, lng: 70 + Math.random() * 15 };
}

/** Point at dKm north of p (1 degree of latitude ~ 111.2 km). */
export const northOf = (p: { lat: number; lng: number }, dKm: number) => ({ lat: p.lat + dKm / 111.2, lng: p.lng });

export async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 8000, everyMs = 50): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

export async function setStatus(token: string, orderId: string, status: string) {
  return api().post(`/api/orders/${orderId}/status`).set(auth(token)).send({ status });
}

/** Place, pay and accept (not READY yet, so the test can position riders first). */
export async function acceptedOrder(customerToken: string, restaurant: { id: string; token: string }) {
  const placed = await placeOrder(customerToken, restaurant.id);
  if (placed.status !== 201) throw new Error(`place failed ${placed.status} ${JSON.stringify(placed.body)}`);
  await markPaid(placed.body.id);
  const acc = await setStatus(restaurant.token, placed.body.id, "ACCEPTED");
  if (acc.status !== 200) throw new Error(`accept failed ${JSON.stringify(acc.body)}`);
  return placed.body as { id: string; pickup: { lat: number; lng: number } };
}

export async function ping(rider: { id: string; token: string }, p: { lat: number; lng: number }) {
  return api().post(`/api/riders/${rider.id}/location`).set(auth(rider.token)).send(p);
}

export async function offersOf(rider: { id: string; token: string }) {
  const r = await api().get(`/api/riders/${rider.id}/offers`).set(auth(rider.token));
  return r.body.offers as { offer_id: string; order_id: string }[];
}

export const WEBHOOK_SECRET = "whsec_aiopen_r2_test";

/** Send a payment webhook signed exactly like the judges' tests do. */
export function sendWebhook(
  body: unknown,
  opts: { secret?: string; t?: number; raw?: string; header?: string | null; contentType?: string | null } = {},
) {
  const raw = opts.raw ?? JSON.stringify(body);
  const t = opts.t ?? Math.floor(Date.now() / 1000);
  const header = opts.header !== undefined ? opts.header : `t=${t},v1=${sign(opts.secret ?? WEBHOOK_SECRET, t, raw)}`;
  let r = api().post("/api/payments/webhook");
  if (header !== null) r = r.set("X-Signature", header);
  if (opts.contentType !== null) r = r.set("Content-Type", opts.contentType ?? "application/json");
  return r.send(raw);
}

export const paymentEvent = (orderId: string, amount: number, id = `evt_${randomUUID()}`) => ({
  id,
  type: "payment.succeeded",
  data: { order_id: orderId, amount },
});
