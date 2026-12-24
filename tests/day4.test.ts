import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pool } from "../src/db/pool.js";
import { redis } from "../src/lib/redis.js";
import { signToken } from "../src/modules/auth/jwt.js";
import { dispatchOrder, retryDelayMs } from "../src/modules/dispatch/dispatch.service.js";
import { startDispatchWorker, stopDispatchWorker } from "../src/modules/dispatch/dispatch.worker.js";
import { closeQueue } from "../src/modules/dispatch/queue.js";
import { surgeFrom } from "../src/modules/dispatch/surge.js";
import { api, auth, makeActors, markPaid, newCity, northOf, offersOf, ping, setStatus, waitFor } from "./helpers.js";

let adminToken: string;
beforeAll(async () => {
  startDispatchWorker();
  const { rows } = await pool.query("INSERT INTO users (role, name) VALUES ('admin', 'Ops') RETURNING id");
  adminToken = signToken({ id: rows[0].id, role: "admin" });
});
afterAll(async () => {
  await stopDispatchWorker();
  await closeQueue();
  await pool.end();
  redis.disconnect();
});

type Pt = { lat: number; lng: number };
type Actor = { id: string; token: string };

/** Place + pay + accept an order with a chosen drop point (READY is set by the test). */
async function acceptedTo(customer: Actor, restaurant: Actor, delivery: Pt) {
  const res = await api().post("/api/orders").set(auth(customer.token)).set("Idempotency-Key", randomUUID())
    .send({ restaurant_id: restaurant.id, items: [{ name: "Biryani", price: 200, qty: 1 }], delivery });
  expect(res.status).toBe(201);
  await markPaid(res.body.id);
  expect((await setStatus(restaurant.token, res.body.id, "ACCEPTED")).status).toBe(200);
  return res.body as { id: string; pickup: Pt };
}

describe("retry slow-down (unit)", () => {
  it("doubles the wait each time nobody is free, up to the cap", () => {
    // tests run with DISPATCH_RETRY_MS=300 (production 10 s) and the default cap of 60 s
    expect(retryDelayMs(0)).toBe(300);
    expect(retryDelayMs(1)).toBe(600);
    expect(retryDelayMs(2)).toBe(1200);
    expect(retryDelayMs(20)).toBe(60_000);
  });
});

describe("surge rule (unit)", () => {
  it("is active only when waiting orders outnumber free riders (and at least 3 are waiting)", () => {
    expect(surgeFrom(2, 0).active).toBe(false); // too few orders to call it a surge
    expect(surgeFrom(3, 3).active).toBe(false); // enough riders
    expect(surgeFrom(4, 2)).toMatchObject({ active: true, extra_minutes: 5, ratio: 2 });
    expect(surgeFrom(5, 1)).toMatchObject({ active: true, extra_minutes: 20 }); // capped at 20 min
    expect(surgeFrom(3, 0)).toMatchObject({ active: true, extra_minutes: 15 });
  });
});

describe("dispatch gives up after 2 hours (protects the free database budget)", () => {
  it("an order waiting > 2 h with no rider is marked DISPATCH_STALLED once and not retried", async () => {
    const city = newCity();
    const w = await makeActors({ riders: 0, restaurants: 1, customers: 1, near: city });
    const o = await acceptedTo(w.customers[0]!, w.restaurants[0]!, northOf(city, 1));
    // realistic timeline: placed 3.5 h ago, ready 3 h ago, promised for 3 h ago
    await pool.query(
      `UPDATE orders SET status = 'READY', created_at = now() - interval '210 minutes', paid_at = now() - interval '209 minutes',
         accepted_at = now() - interval '205 minutes', ready_at = now() - interval '180 minutes', promised_at = now() - interval '180 minutes'
       WHERE id = $1`,
      [o.id],
    );
    expect((await dispatchOrder(o.id)).result).toBe("stalled");
    expect((await dispatchOrder(o.id)).result).toBe("stalled");
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM order_events WHERE order_id = $1 AND type = 'DISPATCH_STALLED'", [o.id]);
    expect(rows[0].n).toBe(1);
    const delays = await api().get("/api/support/delays").set(auth(adminToken));
    expect(delays.body.orders.find((x: { order_id: string }) => x.order_id === o.id)?.reason_code).toBe("DISPATCH_STALLED");
  });
});

describe("batching (bonus)", () => {
  it("a rider already carrying an order from the same restaurant gets a second order going the same way, even if another rider is closer", async () => {
    const city = newCity();
    const w = await makeActors({ riders: 2, restaurants: 1, customers: 1, near: city });
    const [carrier, closer] = w.riders as Array<Actor & { capacity: number }>;
    const drop = northOf(city, 3);

    // 1) carrier takes order 1 (closer rider is far away for now)
    await ping(closer!, northOf(city, 40));
    const o1 = await acceptedTo(w.customers[0]!, w.restaurants[0]!, drop);
    await ping(carrier!, northOf(o1.pickup, 0.5));
    await setStatus(w.restaurants[0]!.token, o1.id, "READY");
    const [off1] = await waitFor(async () => (await offersOf(carrier!)).length > 0 && offersOf(carrier!));
    expect((await api().post(`/api/riders/${carrier!.id}/offers/${off1!.offer_id}/accept`).set(auth(carrier!.token))).status).toBe(200);

    // 2) now the other rider is closer (0.3 km) than the carrier (1.5 km)
    await ping(closer!, northOf(o1.pickup, 0.3));
    await ping(carrier!, northOf(o1.pickup, 1.5));

    // order 2: same restaurant, drop 0.5 km from order 1's drop -> batched onto the carrier
    const o2 = await acceptedTo(w.customers[0]!, w.restaurants[0]!, northOf(drop, 0.5));
    await setStatus(w.restaurants[0]!.token, o2.id, "READY");
    const offers = await waitFor(async () => {
      const list = (await api().get(`/api/riders/${carrier!.id}/offers`).set(auth(carrier!.token))).body.offers;
      return list.length > 0 && list;
    });
    expect(offers[0].order_id).toBe(o2.id);
    expect(offers[0].batched_with).toEqual([o1.id]);
    expect(await offersOf(closer!)).toHaveLength(0);
  });

  it("no batching when the drop is in a different direction: the nearest rider gets it", async () => {
    const city = newCity();
    const w = await makeActors({ riders: 2, restaurants: 1, customers: 1, near: city });
    const [carrier, closer] = w.riders as Array<Actor & { capacity: number }>;
    await ping(closer!, northOf(city, 40));
    const o1 = await acceptedTo(w.customers[0]!, w.restaurants[0]!, northOf(city, 3));
    await ping(carrier!, northOf(o1.pickup, 0.5));
    await setStatus(w.restaurants[0]!.token, o1.id, "READY");
    const [off1] = await waitFor(async () => (await offersOf(carrier!)).length > 0 && offersOf(carrier!));
    await api().post(`/api/riders/${carrier!.id}/offers/${off1!.offer_id}/accept`).set(auth(carrier!.token));
    await ping(closer!, northOf(o1.pickup, 0.3));
    await ping(carrier!, northOf(o1.pickup, 1.5));

    const o2 = await acceptedTo(w.customers[0]!, w.restaurants[0]!, northOf(city, -4)); // 7 km from order 1's drop
    await setStatus(w.restaurants[0]!.token, o2.id, "READY");
    const offers = await waitFor(async () => (await offersOf(closer!)).length > 0 && offersOf(closer!));
    expect(offers[0]!.order_id).toBe(o2.id);
  });
});

describe("surge-aware assignment (bonus)", () => {
  it("more waiting orders than free riders: surge is measured, ETAs and new promises include the extra wait", async () => {
    const city = newCity();
    const w = await makeActors({ riders: 1, restaurants: 1, customers: 1, near: city });
    await ping(w.riders[0]!, northOf(city, 40)); // the only rider is far away: 0 free riders nearby
    const orders = [];
    for (let i = 0; i < 3; i++) orders.push(await acceptedTo(w.customers[0]!, w.restaurants[0]!, northOf(city, 2)));

    const baseline = await acceptedTo(w.customers[0]!, w.restaurants[0]!, northOf(city, 2)); // placed before surge
    for (const o of orders) await setStatus(w.restaurants[0]!.token, o.id, "READY");

    const surge = await waitFor(async () => {
      const r = await api().get(`/api/restaurants/${w.restaurants[0]!.id}/surge`).set(auth(w.customers[0]!.token));
      return r.body.active && r.body;
    });
    expect(surge).toMatchObject({ active: true, demand: 3, free_riders: 0, extra_minutes: 15 });

    const view = await api().get(`/api/orders/${orders[0]!.id}`).set(auth(w.customers[0]!.token));
    expect(view.body.eta.stage).toBe("WAITING_FOR_RIDER");
    expect(view.body.eta.surge_extra_min).toBe(15);

    // a new order placed during surge gets a later promise than the same order placed before surge
    const during = await api().post("/api/orders").set(auth(w.customers[0]!.token)).set("Idempotency-Key", randomUUID())
      .send({ restaurant_id: w.restaurants[0]!.id, items: [{ name: "Biryani", price: 200, qty: 1 }], delivery: northOf(city, 2) });
    const before = (await pool.query("SELECT promised_at - created_at AS d FROM orders WHERE id = $1", [baseline.id])).rows[0].d;
    const after = (await pool.query("SELECT promised_at - created_at AS d FROM orders WHERE id = $1", [during.body.id])).rows[0].d;
    const minutes = (iv: { minutes?: number; seconds?: number; milliseconds?: number }) => (iv.minutes ?? 0) + (iv.seconds ?? 0) / 60;
    expect(Math.round(minutes(after) - minutes(before))).toBe(15);
  });
});

describe("admin cleanup + restaurants list", () => {
  it("cancels stale unfinished orders, closes their offers, repairs rider loads; dry run only counts; admin only", async () => {
    const city = newCity();
    const w = await makeActors({ riders: 1, restaurants: 1, customers: 1, near: city });
    const stale = await acceptedTo(w.customers[0]!, w.restaurants[0]!, northOf(city, 1));
    const fresh = await acceptedTo(w.customers[0]!, w.restaurants[0]!, northOf(city, 1));
    await pool.query("UPDATE orders SET created_at = now() - interval '3 hours' WHERE id = $1", [stale.id]);
    await pool.query("UPDATE riders SET active_orders = 2 WHERE id = $1", [w.riders[0]!.id]); // wrong on purpose

    expect((await api().post("/api/admin/cleanup").set(auth(w.customers[0]!.token)).send({})).status).toBe(403);
    const dry = await api().post("/api/admin/cleanup").set(auth(adminToken)).send({ older_than_minutes: 120, dry_run: true });
    expect(dry.body.would_cancel_orders).toBeGreaterThanOrEqual(1);
    expect((await pool.query("SELECT status FROM orders WHERE id = $1", [stale.id])).rows[0].status).toBe("ACCEPTED");

    const run = await api().post("/api/admin/cleanup").set(auth(adminToken)).send({ older_than_minutes: 120 });
    expect(run.status).toBe(200);
    expect(run.body.cancelled_orders).toBeGreaterThanOrEqual(1);
    expect(run.body.riders_repaired).toBeGreaterThanOrEqual(1);
    const rows = (await pool.query("SELECT id, status, cancel_reason FROM orders WHERE id = ANY($1)", [[stale.id, fresh.id]])).rows;
    expect(rows.find((r) => r.id === stale.id)).toMatchObject({ status: "CANCELLED", cancel_reason: "stale test data (admin cleanup)" });
    expect(rows.find((r) => r.id === fresh.id)!.status).toBe("ACCEPTED"); // recent orders untouched
    expect((await pool.query("SELECT active_orders FROM riders WHERE id = $1", [w.riders[0]!.id])).rows[0].active_orders).toBe(0);
  });

  it("GET /api/restaurants lists restaurants with their ids", async () => {
    const w = await makeActors({ riders: 0, restaurants: 1, customers: 1, near: newCity() });
    const res = await api().get("/api/restaurants?limit=200").set(auth(w.customers[0]!.token));
    expect(res.status).toBe(200);
    expect(res.body.restaurants.map((r: { id: string }) => r.id)).toContain(w.restaurants[0]!.id);
    expect((await api().get("/api/restaurants")).status).toBe(401);
  });
});
