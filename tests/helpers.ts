import { randomUUID } from "node:crypto";
import request from "supertest";
import { createApp } from "../src/app.js";
import { pool } from "../src/db/pool.js";

export const app = createApp();
export const api = () => request(app);

export const NEAR = { lat: 12.9716, lng: 77.5946 };

export async function makeActors(n: { riders?: number; restaurants?: number; customers?: number } = {}) {
  const res = await api()
    .post("/api/eval/actors")
    .send({ riders: n.riders ?? 1, restaurants: n.restaurants ?? 1, customers: n.customers ?? 1, near: NEAR, rider_capacity: 2 });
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
