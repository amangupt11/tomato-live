import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pool } from "../src/db/pool.js";
import { redis } from "../src/lib/redis.js";
import { dispatchOrder } from "../src/modules/dispatch/dispatch.service.js";
import { startDispatchWorker, stopDispatchWorker } from "../src/modules/dispatch/dispatch.worker.js";
import { closeQueue } from "../src/modules/dispatch/queue.js";
import { LASTSEEN_KEY } from "../src/modules/riders/locationStore.js";
import { signToken } from "../src/modules/auth/jwt.js";
import { acceptedOrder, api, auth, makeActors, newCity, northOf, offersOf, ping, setStatus, waitFor } from "./helpers.js";

beforeAll(() => {
  startDispatchWorker();
});
afterAll(async () => {
  await stopDispatchWorker();
  await closeQueue();
  await pool.end();
  redis.disconnect();
});

type Rider = { id: string; token: string; capacity: number };

/** One restaurant, one customer and n riders in a fresh city; riders start far away until they ping. */
async function world(nRiders: number, capacity = 2) {
  const city = newCity();
  const a = await makeActors({ riders: nRiders, restaurants: 1, customers: 1, capacity, near: city });
  // Move every rider 40 km away first, so each test decides exactly where riders are.
  for (const r of a.riders) await ping(r, northOf(city, 40));
  return { city, riders: a.riders as Rider[], restaurant: a.restaurants[0]!, customer: a.customers[0]! };
}

const orderRow = async (id: string) => (await pool.query("SELECT * FROM orders WHERE id = $1", [id])).rows[0];
const riderLoad = async (id: string) => (await pool.query("SELECT active_orders FROM riders WHERE id = $1", [id])).rows[0].active_orders as number;

describe("rider location (M3)", () => {
  it("rider can ping only for themself; data is validated", async () => {
    const w = await world(2);
    const [a, b] = w.riders;
    expect((await ping(a!, { lat: w.city.lat, lng: w.city.lng })).status).toBe(200);
    expect((await api().post(`/api/riders/${a!.id}/location`).set(auth(b!.token)).send({ lat: 1, lng: 1 })).status).toBe(403);
    expect((await api().post(`/api/riders/${a!.id}/location`).set(auth(w.customer.token)).send({ lat: 1, lng: 1 })).status).toBe(403);
    const bad = await api().post(`/api/riders/${a!.id}/location`).set(auth(a!.token)).send({ lat: 200, lng: 1 });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("VALIDATION_ERROR");
    // an impossible optional value (GPS glitch) does not lose the location; it is just ignored
    expect((await api().post(`/api/riders/${a!.id}/location`).set(auth(a!.token)).send({ lat: 12.2, lng: 77.2, speed_kmh: 900, heading: -5 })).status).toBe(200);
    // latitude/longitude spelling accepted
    expect((await api().post(`/api/riders/${a!.id}/location`).set(auth(a!.token)).send({ latitude: 12.1, longitude: 77.1 })).status).toBe(200);
  });

  it("status shows online, and offline after 60 s of silence", async () => {
    const w = await world(1);
    const r = w.riders[0]!;
    await ping(r, w.city);
    const on = await api().get(`/api/riders/${r.id}`).set(auth(r.token));
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({ online: true, capacity: 2, active_orders: 0, offline_after_s: 60 });
    expect(on.body.location.lat).toBeCloseTo(w.city.lat, 5);

    await redis.zadd(LASTSEEN_KEY, Date.now() - 61_000, r.id); // simulate 61 s of silence
    const off = await api().get(`/api/riders/${r.id}`).set(auth(r.token));
    expect(off.body.online).toBe(false);
    expect(off.body.seconds_since_last_ping).toBeGreaterThanOrEqual(61);
  });
});

describe("dispatch (M4)", () => {
  it("READY order is offered to the NEAREST online rider, by the worker (not the request)", async () => {
    const w = await world(3);
    const order = await acceptedOrder(w.customer.token, w.restaurant);
    const [near, mid, far] = w.riders;
    await ping(near!, northOf(order.pickup, 0.5));
    await ping(mid!, northOf(order.pickup, 1.5));
    await ping(far!, northOf(order.pickup, 3));

    const ready = await setStatus(w.restaurant.token, order.id, "READY");
    expect(ready.status).toBe(200);
    expect(ready.body.rider_id).toBeNull(); // the HTTP request did not assign anyone itself

    const offers = await waitFor(async () => (await offersOf(near!)).length > 0 && offersOf(near!));
    expect(offers[0]!.order_id).toBe(order.id);
    expect(await offersOf(mid!)).toHaveLength(0);
    expect(await offersOf(far!)).toHaveLength(0);
  });

  it("offline riders are skipped", async () => {
    const w = await world(2);
    const order = await acceptedOrder(w.customer.token, w.restaurant);
    const [silent, active] = w.riders;
    await ping(silent!, northOf(order.pickup, 0.2));
    await redis.zadd(LASTSEEN_KEY, Date.now() - 61_000, silent!.id); // nearest, but silent for 61 s
    await ping(active!, northOf(order.pickup, 2));
    await setStatus(w.restaurant.token, order.id, "READY");
    await waitFor(async () => (await offersOf(active!)).length > 0);
    expect(await offersOf(silent!)).toHaveLength(0);
  });

  it("searches 5 km first, then 10 km; nobody beyond 10 km; retries until someone comes online", async () => {
    const w = await world(2);
    const order = await acceptedOrder(w.customer.token, w.restaurant);
    const [at7, at15] = w.riders;
    await ping(at15!, northOf(order.pickup, 15));
    await setStatus(w.restaurant.token, order.id, "READY");
    // nobody within 10 km -> NO_RIDER_AVAILABLE recorded, and the worker keeps retrying
    await waitFor(async () => {
      const ev = await pool.query("SELECT 1 FROM order_events WHERE order_id = $1 AND type = 'NO_RIDER_AVAILABLE'", [order.id]);
      return (ev.rowCount ?? 0) > 0;
    });
    expect(await offersOf(at15!)).toHaveLength(0);
    // a rider appears at 7 km -> found by the second (10 km) search on the next retry
    await ping(at7!, northOf(order.pickup, 7));
    const offers = await waitFor(async () => (await offersOf(at7!)).length > 0 && offersOf(at7!));
    expect(offers[0]!.order_id).toBe(order.id);
  });

  it("offer expires after the timeout and moves to the next rider; a late accept gets 409 OFFER_EXPIRED", async () => {
    const w = await world(2);
    const order = await acceptedOrder(w.customer.token, w.restaurant);
    const [first, second] = w.riders;
    await ping(first!, northOf(order.pickup, 0.3));
    await ping(second!, northOf(order.pickup, 1));
    await setStatus(w.restaurant.token, order.id, "READY");

    const [firstOffer] = await waitFor(async () => (await offersOf(first!)).length > 0 && offersOf(first!));
    // first rider does nothing; after the timeout (1.5 s in tests, 30 s in production) the second rider gets it
    const [secondOffer] = await waitFor(async () => (await offersOf(second!)).length > 0 && offersOf(second!), 6000);
    expect(secondOffer!.order_id).toBe(order.id);
    expect(await offersOf(first!)).toHaveLength(0);

    const late = await api().post(`/api/riders/${first!.id}/offers/${firstOffer!.offer_id}/accept`).set(auth(first!.token));
    expect(late.status).toBe(409);
    expect(late.body.error.code).toBe("OFFER_EXPIRED");

    const ok = await api().post(`/api/riders/${second!.id}/offers/${secondOffer!.offer_id}/accept`).set(auth(second!.token));
    expect(ok.status).toBe(200);
    expect(ok.body.order.rider_id).toBe(second!.id);
    expect(await riderLoad(first!.id)).toBe(0);
    expect(await riderLoad(second!.id)).toBe(1);
  });

  it("reject moves the order to the next rider immediately", async () => {
    const w = await world(2);
    const order = await acceptedOrder(w.customer.token, w.restaurant);
    const [first, second] = w.riders;
    await ping(first!, northOf(order.pickup, 0.3));
    await ping(second!, northOf(order.pickup, 1));
    await setStatus(w.restaurant.token, order.id, "READY");
    const [offer] = await waitFor(async () => (await offersOf(first!)).length > 0 && offersOf(first!));
    const t0 = Date.now();
    const rej = await api().post(`/api/riders/${first!.id}/offers/${offer!.offer_id}/reject`).set(auth(first!.token)).send({ reason: "flat tyre" });
    expect(rej.status).toBe(200);
    expect(rej.body.status).toBe("REJECTED");
    await waitFor(async () => (await offersOf(second!)).length > 0);
    expect(Date.now() - t0).toBeLessThan(1500); // faster than the offer timeout
  });

  it("riders cannot see or answer other riders' offers", async () => {
    const w = await world(2);
    const order = await acceptedOrder(w.customer.token, w.restaurant);
    const [owner, other] = w.riders;
    await ping(owner!, northOf(order.pickup, 0.3));
    await setStatus(w.restaurant.token, order.id, "READY");
    const [offer] = await waitFor(async () => (await offersOf(owner!)).length > 0 && offersOf(owner!));
    expect((await api().get(`/api/riders/${owner!.id}/offers`).set(auth(other!.token))).status).toBe(403);
    const steal = await api().post(`/api/riders/${other!.id}/offers/${offer!.offer_id}/accept`).set(auth(other!.token));
    expect(steal.status).toBe(404);
    expect(steal.body.error.code).toBe("OFFER_NOT_FOUND");
  });

  it("accepting twice is safe (same answer); pickup + delivery free the rider's slot", async () => {
    const w = await world(1);
    const r = w.riders[0]!;
    const order = await acceptedOrder(w.customer.token, w.restaurant);
    await ping(r, northOf(order.pickup, 0.2));
    await setStatus(w.restaurant.token, order.id, "READY");
    const [offer] = await waitFor(async () => (await offersOf(r)).length > 0 && offersOf(r));
    const url = `/api/riders/${r.id}/offers/${offer!.offer_id}/accept`;
    const a1 = await api().post(url).set(auth(r.token));
    const a2 = await api().post(url).set(auth(r.token));
    expect([a1.status, a2.status]).toEqual([200, 200]);
    expect(await riderLoad(r.id)).toBe(1);
    expect((await setStatus(r.token, order.id, "PICKED_UP")).status).toBe(200);
    expect((await setStatus(r.token, order.id, "DELIVERED")).status).toBe(200);
    expect(await riderLoad(r.id)).toBe(0);
    const tl = (await api().get(`/api/orders/${order.id}`).set(auth(w.customer.token))).body.timeline.map((e: { type: string }) => e.type);
    expect(tl).toEqual(expect.arrayContaining(["OFFER_CREATED", "RIDER_ASSIGNED"]));
  });

  it("admin cancelling a READY order closes its open offer; a later accept gets 409", async () => {
    const w = await world(1);
    const r = w.riders[0]!;
    const order = await acceptedOrder(w.customer.token, w.restaurant);
    await ping(r, northOf(order.pickup, 0.2));
    await setStatus(w.restaurant.token, order.id, "READY");
    const [offer] = await waitFor(async () => (await offersOf(r)).length > 0 && offersOf(r));

    const { rows } = await pool.query("INSERT INTO users (role, name) VALUES ('admin', 'Test Admin') RETURNING id");
    const adminToken = signToken({ id: rows[0].id, role: "admin" });
    const cancel = await api().post(`/api/orders/${order.id}/status`).set(auth(adminToken)).send({ status: "CANCELLED", reason: "restaurant closed" });
    expect(cancel.status).toBe(200);
    expect(await offersOf(r)).toHaveLength(0); // the open offer was closed in the same transaction

    const res = await api().post(`/api/riders/${r.id}/offers/${offer!.offer_id}/accept`).set(auth(r.token));
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("OFFER_NOT_PENDING");
    expect(await riderLoad(r.id)).toBe(0);
  });

  it("a rider at capacity gets no new offers", async () => {
    const w = await world(1, 1); // capacity 1
    const r = w.riders[0]!;
    const o1 = await acceptedOrder(w.customer.token, w.restaurant);
    const o2 = await acceptedOrder(w.customer.token, w.restaurant);
    await ping(r, northOf(o1.pickup, 0.2));
    await setStatus(w.restaurant.token, o1.id, "READY");
    const [offer] = await waitFor(async () => (await offersOf(r)).length > 0 && offersOf(r));
    await api().post(`/api/riders/${r.id}/offers/${offer!.offer_id}/accept`).set(auth(r.token));
    await setStatus(w.restaurant.token, o2.id, "READY");
    await new Promise((res) => setTimeout(res, 800));
    expect(await offersOf(r)).toHaveLength(0);
    expect((await orderRow(o2.id)).rider_id).toBeNull();
  });
});

describe("dispatch races (G1)", () => {
  it("20 parallel dispatch runs for one order create exactly one open offer", async () => {
    const w = await world(5);
    const order = await acceptedOrder(w.customer.token, w.restaurant);
    for (const r of w.riders) await ping(r, northOf(order.pickup, 0.5));
    await pool.query("UPDATE orders SET status = 'READY', ready_at = now() WHERE id = $1", [order.id]); // no listener, call directly
    const results = await Promise.all(Array.from({ length: 20 }, () => dispatchOrder(order.id)));
    expect(results.filter((r) => r.result === "offered")).toHaveLength(1);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM offers WHERE order_id = $1 AND status = 'PENDING'", [order.id]);
    expect(rows[0].n).toBe(1);
  });

  it("20 parallel accepts of the same offer assign the order once and count the rider's load once", async () => {
    const w = await world(1);
    const r = w.riders[0]!;
    const order = await acceptedOrder(w.customer.token, w.restaurant);
    await ping(r, northOf(order.pickup, 0.2));
    await setStatus(w.restaurant.token, order.id, "READY");
    const [offer] = await waitFor(async () => (await offersOf(r)).length > 0 && offersOf(r));
    const res = await Promise.all(Array.from({ length: 20 }, () => api().post(`/api/riders/${r.id}/offers/${offer!.offer_id}/accept`).set(auth(r.token))));
    expect(res.every((x) => x.status === 200)).toBe(true);
    expect(await riderLoad(r.id)).toBe(1);
    expect((await orderRow(order.id)).rider_id).toBe(r.id);
  });

  it("forced over-offer: two open offers to a capacity-1 rider, accepted at the same moment -> one 200, one 409 RIDER_AT_CAPACITY", async () => {
    const w = await world(1, 1);
    const r = w.riders[0]!;
    const o1 = await acceptedOrder(w.customer.token, w.restaurant);
    const o2 = await acceptedOrder(w.customer.token, w.restaurant);
    // Build the rare race by hand (dispatch itself avoids it): both orders READY, both offered to the same full-capacity-1 rider.
    await pool.query("UPDATE orders SET status = 'READY', ready_at = now() WHERE id = ANY($1)", [[o1.id, o2.id]]);
    const { rows } = await pool.query(
      `INSERT INTO offers (order_id, rider_id, expires_at) SELECT unnest($1::uuid[]), $2, now() + interval '30 seconds' RETURNING id`,
      [[o1.id, o2.id], r.id],
    );
    const res = await Promise.all(rows.map((o) => api().post(`/api/riders/${r.id}/offers/${o.id}/accept`).set(auth(r.token))));
    const codes = res.map((x) => x.status).sort();
    expect(codes).toEqual([200, 409]);
    expect(res.find((x) => x.status === 409)!.body.error.code).toBe("RIDER_AT_CAPACITY");
    expect(await riderLoad(r.id)).toBe(1);
  });

  it(
    "simulator: 100 riders (capacity 2), 300 orders -> every order delivered once, no rider ever above capacity",
    async () => {
      const w = await world(100, 2);
      const city = w.city;
      // Riders spread within 3 km of the restaurant's city centre
      await Promise.all(w.riders.map((r, i) => ping(r, northOf({ lat: city.lat, lng: city.lng + ((i % 10) - 5) * 0.003 }, (i % 7) * 0.4))));

      // 300 orders become READY over a short burst
      const orders: string[] = [];
      for (let i = 0; i < 300; i++) orders.push((await acceptedOrder(w.customer.token, w.restaurant)).id);
      await Promise.all(orders.map((id) => setStatus(w.restaurant.token, id, "READY")));

      // Each rider: poll offers; accept (10% are ignored to exercise timeouts); then pick up and deliver.
      const deadline = Date.now() + 100_000;
      let maxLoadSeen = 0;
      const riderLoop = async (r: Rider, idx: number) => {
        let n = 0;
        const ignored = new Set<string>();
        while (Date.now() < deadline) {
          const { rows } = await pool.query("SELECT count(*)::int AS left FROM orders WHERE id = ANY($1) AND status <> 'DELIVERED'", [orders]);
          if (rows[0].left === 0) return;
          const offers = await offersOf(r);
          for (const o of offers) {
            if (ignored.has(o.offer_id)) continue;
            if ((idx + n++) % 10 === 0) {
              ignored.add(o.offer_id); // never answer this one: it must expire and move to another rider
              continue;
            }
            const acc = await api().post(`/api/riders/${r.id}/offers/${o.offer_id}/accept`).set(auth(r.token));
            if (acc.status !== 200) continue;
            maxLoadSeen = Math.max(maxLoadSeen, await riderLoad(r.id));
            // deliver a little later (frees the slot)
            setTimeout(async () => {
              await setStatus(r.token, o.order_id, "PICKED_UP");
              await setStatus(r.token, o.order_id, "DELIVERED");
            }, 150);
          }
          await ping(r, northOf(city, (idx % 7) * 0.4));
          await new Promise((res) => setTimeout(res, 100));
        }
      };
      await Promise.all(w.riders.map((r, i) => riderLoop(r, i)));
      await new Promise((res) => setTimeout(res, 500));

      // Every order delivered exactly once, by exactly one rider
      const { rows: done } = await pool.query(
        "SELECT status, rider_id FROM orders WHERE id = ANY($1)",
        [orders],
      );
      expect(done.filter((o) => o.status === "DELIVERED")).toHaveLength(300);
      const { rows: acc } = await pool.query(
        "SELECT order_id, count(*)::int AS n FROM offers WHERE order_id = ANY($1) AND status = 'ACCEPTED' GROUP BY order_id",
        [orders],
      );
      expect(acc).toHaveLength(300);
      expect(acc.every((a) => a.n === 1)).toBe(true); // zero double assignment
      // No rider above capacity at any time we looked, and all slots freed at the end
      expect(maxLoadSeen).toBeLessThanOrEqual(2);
      const { rows: loads } = await pool.query("SELECT max(active_orders)::int AS mx, sum(active_orders)::int AS total FROM riders WHERE id = ANY($1)", [w.riders.map((r) => r.id)]);
      expect(loads[0].total).toBe(0);
      // Timeouts really happened (riders ignored some offers) and were handled
      const { rows: exp } = await pool.query("SELECT count(*)::int AS n FROM offers WHERE order_id = ANY($1) AND status = 'EXPIRED'", [orders]);
      expect(exp[0].n).toBeGreaterThan(0);
    },
    120_000,
  );
});
