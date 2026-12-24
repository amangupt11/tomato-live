import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pool } from "../src/db/pool.js";
import { redis } from "../src/lib/redis.js";
import { closeQueue } from "../src/modules/dispatch/queue.js";
import { api, auth, makeActors, markPaid, NEAR, placeOrder } from "./helpers.js";

let actors: Awaited<ReturnType<typeof makeActors>>;

beforeAll(async () => {
  actors = await makeActors({ riders: 2, restaurants: 2, customers: 2 });
});
afterAll(async () => {
  await closeQueue();
  await pool.end();
  redis.disconnect();
});

const cust = () => actors.customers[0]!;
const rest = () => actors.restaurants[0]!;

describe("eval hook", () => {
  it("returns the exact contract shape", async () => {
    const res = await api().post("/api/eval/actors").send({ riders: 3, restaurants: 1, customers: 1, near: NEAR, rider_capacity: 2 });
    expect(res.status).toBe(201);
    expect(res.body.riders).toHaveLength(3);
    expect(Object.keys(res.body.riders[0]).sort()).toEqual(["capacity", "id", "token"]);
    expect(res.body.riders[0].capacity).toBe(2);
    expect(Object.keys(res.body.restaurants[0]).sort()).toEqual(["id", "token"]);
    // riders are placed on the map immediately
    expect(await redis.geopos("riders:geo", res.body.riders[0].id)).not.toEqual([null]);
  });
});

describe("auth and errors", () => {
  it("401 without a token, in the standard error format", async () => {
    const res = await api().get(`/api/orders/${randomUUID()}`);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("UNAUTHORIZED");
    expect(res.body.error.request_id).toBeTruthy();
  });

  it("401 with a forged token", async () => {
    const res = await api().get("/api/orders").set(auth("eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4Iiwicm9sZSI6ImFkbWluIn0."));
    expect(res.status).toBe(401);
  });

  it("403 when a restaurant tries to place an order", async () => {
    const res = await api().post("/api/orders").set(auth(rest().token)).set("Idempotency-Key", "x1").send({});
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("FORBIDDEN");
  });

  it("400 VALIDATION_ERROR with details for a bad body", async () => {
    const res = await api().post("/api/orders").set(auth(cust().token)).set("Idempotency-Key", randomUUID()).send({ restaurant_id: "nope" });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
    expect(Array.isArray(res.body.error.details)).toBe(true);
  });

  it("400 INVALID_JSON for broken JSON", async () => {
    const res = await api().post("/api/orders").set(auth(cust().token)).set("Content-Type", "application/json").send("{bad");
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("INVALID_JSON");
  });

  it("404 in the same format for unknown routes", async () => {
    const res = await api().get("/api/nope");
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("NOT_FOUND");
  });
});

describe("POST /api/orders (idempotent create)", () => {
  it("requires Idempotency-Key", async () => {
    const res = await api().post("/api/orders").set(auth(cust().token)).send({ restaurant_id: rest().id, total: 100 });
    expect(res.status).toBe(400);
  });

  it("creates an order with id, status and server-computed total", async () => {
    const res = await placeOrder(cust().token, rest().id);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ status: "PLACED", total: 240, payment_status: "PENDING" });
    expect(res.body.id).toMatch(/[0-9a-f-]{36}/);
  });

  it("accepts camelCase / quantity / dropoff spellings and falls back to the customer's saved location", async () => {
    const a = await api().post("/api/orders").set(auth(cust().token)).set("Idempotency-Key", randomUUID())
      .send({ restaurantId: rest().id, items: [{ name: "Tea", unit_price: 15.5, quantity: 3 }], dropoff: { latitude: 12.98, longitude: 77.6 } });
    expect(a.status).toBe(201);
    expect(a.body.total).toBe(46.5);
    expect(a.body.delivery).toEqual({ lat: 12.98, lng: 77.6 });
    const b = await api().post("/api/orders").set(auth(cust().token)).set("Idempotency-Key", randomUUID()).send({ restaurant_id: rest().id, amount: 99 });
    expect(b.status).toBe(201);
    expect(b.body.total).toBe(99);
  });

  it("items without a price use the documented demo price; a bare {restaurant_id} gets one demo item", async () => {
    const a = await api().post("/api/orders").set(auth(cust().token)).set("Idempotency-Key", randomUUID())
      .send({ restaurant_id: rest().id, items: [{ menu_item_id: "m-42", quantity: 3 }] });
    expect(a.status).toBe(201);
    expect(a.body.total).toBe(300);
    expect(a.body.items[0]).toMatchObject({ name: "item m-42", price: 100, qty: 3 });
    const b = await api().post("/api/orders").set(auth(cust().token)).set("Idempotency-Key", randomUUID()).send({ restaurant_id: rest().id });
    expect(b.status).toBe(201);
    expect(b.body.total).toBe(100);
  });

  it("same key + same body returns the same order (no duplicate)", async () => {
    const key = randomUUID();
    const first = await placeOrder(cust().token, rest().id, key);
    const second = await placeOrder(cust().token, rest().id, key);
    expect(second.status).toBe(201);
    expect(second.body.id).toBe(first.body.id);
    expect(second.headers["idempotent-replayed"]).toBe("true");
  });

  it("same key + different body is rejected", async () => {
    const key = randomUUID();
    await placeOrder(cust().token, rest().id, key);
    const res = await api().post("/api/orders").set(auth(cust().token)).set("Idempotency-Key", key).send({ restaurant_id: rest().id, total: 1 });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
  });

  it("20 parallel requests with one key create exactly one order", async () => {
    const key = randomUUID();
    const results = await Promise.all(Array.from({ length: 20 }, () => placeOrder(cust().token, rest().id, key)));
    expect(results.every((r) => r.status === 201)).toBe(true);
    expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM idempotency_keys WHERE key = $1", [key]);
    expect(rows[0].n).toBe(1);
  });

  it("the same key used by two different customers gives two orders", async () => {
    const key = randomUUID();
    const a = await placeOrder(actors.customers[0]!.token, rest().id, key);
    const b = await placeOrder(actors.customers[1]!.token, rest().id, key);
    expect(a.body.id).not.toBe(b.body.id);
  });

  it("unknown restaurant gives 422", async () => {
    const res = await placeOrder(cust().token, randomUUID());
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe("RESTAURANT_NOT_FOUND");
  });
});

describe("status changes", () => {
  it("restaurant cannot accept before payment", async () => {
    const o = (await placeOrder(cust().token, rest().id)).body;
    const res = await api().post(`/api/orders/${o.id}/status`).set(auth(rest().token)).send({ status: "ACCEPTED" });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("PAYMENT_PENDING");
  });

  it("illegal jump is rejected with 409 INVALID_TRANSITION", async () => {
    const o = (await placeOrder(cust().token, rest().id)).body;
    const res = await api().post(`/api/orders/${o.id}/status`).set(auth(rest().token)).send({ status: "DELIVERED" });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("INVALID_TRANSITION");
  });

  it("another restaurant cannot touch the order", async () => {
    const o = (await placeOrder(cust().token, rest().id)).body;
    await markPaid(o.id);
    const res = await api().post(`/api/orders/${o.id}/status`).set(auth(actors.restaurants[1]!.token)).send({ status: "ACCEPTED" });
    expect(res.status).toBe(403);
  });

  it("paid order goes PLACED -> ACCEPTED -> READY and the timeline records it", async () => {
    const o = (await placeOrder(cust().token, rest().id)).body;
    await markPaid(o.id);
    expect((await api().post(`/api/orders/${o.id}/status`).set(auth(rest().token)).send({ status: "accepted" })).status).toBe(200);
    const ready = await api().post(`/api/orders/${o.id}/status`).set(auth(rest().token)).send({ status: "READY" });
    expect(ready.status).toBe(200);
    expect(ready.body.status).toBe("READY");
    expect(ready.body.ready_at).toBeTruthy();
    const got = await api().get(`/api/orders/${o.id}`).set(auth(cust().token));
    expect(got.body.timeline.map((e: { to_status: string }) => e.to_status)).toEqual(["PLACED", "ACCEPTED", "READY"]);
  });

  it("customer can cancel while PLACED; paid orders become REFUND_PENDING", async () => {
    const o = (await placeOrder(cust().token, rest().id)).body;
    await markPaid(o.id);
    const res = await api().post(`/api/orders/${o.id}/status`).set(auth(cust().token)).send({ status: "CANCELLED", reason: "changed my mind" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "CANCELLED", payment_status: "REFUND_PENDING", cancel_reason: "changed my mind" });
  });

  it("concurrent accept and cancel: exactly one wins", async () => {
    const o = (await placeOrder(cust().token, rest().id)).body;
    await markPaid(o.id);
    const [acc, can] = await Promise.all([
      api().post(`/api/orders/${o.id}/status`).set(auth(rest().token)).send({ status: "ACCEPTED" }),
      api().post(`/api/orders/${o.id}/status`).set(auth(cust().token)).send({ status: "CANCELLED" }),
    ]);
    const wins = [acc.status, can.status].filter((s) => s === 200).length;
    expect(wins).toBe(1);
  });

  it("other customers cannot read the order", async () => {
    const o = (await placeOrder(cust().token, rest().id)).body;
    const res = await api().get(`/api/orders/${o.id}`).set(auth(actors.customers[1]!.token));
    expect(res.status).toBe(403);
  });
});
