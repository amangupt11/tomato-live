import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pool } from "../src/db/pool.js";
import { redis } from "../src/lib/redis.js";
import { startDispatchWorker, stopDispatchWorker } from "../src/modules/dispatch/dispatch.worker.js";
import { closeQueue } from "../src/modules/dispatch/queue.js";
import { computeEta, speedFor } from "../src/modules/tracking/eta.js";
import { closeGateway } from "../src/modules/tracking/sseGateway.js";
import { acceptedOrder, app, auth, api, makeActors, newCity, northOf, offersOf, ping, setStatus, waitFor } from "./helpers.js";

let server: Server;
let base: string;
beforeAll(async () => {
  startDispatchWorker();
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await closeGateway();
  server.close();
  await stopDispatchWorker();
  await closeQueue();
  await pool.end();
  redis.disconnect();
});

type SseEvent = { event: string; data: Record<string, unknown> };

/** Minimal SSE client over fetch (what a browser's EventSource does). */
function openStream(url: string) {
  const events: SseEvent[] = [];
  const ctrl = new AbortController();
  let closed = false;
  const ready = (async () => {
    const res = await fetch(url, { signal: ctrl.signal });
    if (res.status !== 200) {
      closed = true;
      return { status: res.status, body: await res.json() };
    }
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = "";
    (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i: number;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const ev = /^event: (.+)$/m.exec(block)?.[1];
            const data = /^data: (.+)$/m.exec(block)?.[1];
            if (ev && data) events.push({ event: ev, data: JSON.parse(data) });
          }
        }
      } catch {
        /* aborted */
      }
      closed = true;
    })();
    return { status: 200, headers: res.headers };
  })();
  return { events, ready, close: () => ctrl.abort(), isClosed: () => closed };
}

describe("ETA (unit)", () => {
  const pickup = { lat: 12.97, lng: 77.59 };
  const delivery = { lat: 12.97 + 3 / 111.2, lng: 77.59 }; // 3 km north
  it("uses straight-line distance x 1.3 at 20 km/h, by stage", () => {
    const picked = computeEta({ status: "PICKED_UP", pickup, delivery, rider: { ...pickup } });
    expect(picked.stage).toBe("ON_THE_WAY");
    expect(picked.remaining_km).toBeCloseTo(3.9, 1); // 3 km x 1.3
    expect(picked.minutes).toBe(12); // 3.9 km at 20 km/h = 11.7 min
    const toRestaurant = computeEta({ status: "READY", pickup, delivery, rider: { lat: pickup.lat - 1 / 111.2, lng: pickup.lng } });
    expect(toRestaurant.stage).toBe("RIDER_TO_RESTAURANT");
    expect(toRestaurant.remaining_km).toBeCloseTo(5.2, 1); // (1 + 3) x 1.3
    const preparing = computeEta({ status: "ACCEPTED", pickup, delivery, acceptedAt: new Date() });
    expect(preparing.stage).toBe("PREPARING");
    expect(preparing.minutes).toBe(15 + 5 + 12);
    expect(computeEta({ status: "DELIVERED", pickup, delivery }).minutes).toBe(0);
  });
  it("clamps silly rider speeds", () => {
    expect(speedFor(undefined)).toBe(20);
    expect(speedFor(0)).toBe(20); // standing at a red light
    expect(speedFor(120)).toBe(40);
    expect(speedFor(6)).toBe(10);
  });
});

describe("live tracking over SSE (M5)", () => {
  it("rejects missing/invalid token and other customers", async () => {
    const c = newCity();
    const w = await makeActors({ riders: 0, restaurants: 1, customers: 2, near: c });
    const o = await acceptedOrder(w.customers[0]!.token, w.restaurants[0]!);
    expect((await fetch(`${base}/api/orders/${o.id}/track`)).status).toBe(401);
    expect((await fetch(`${base}/api/orders/${o.id}/track?token=bad`)).status).toBe(401);
    expect((await fetch(`${base}/api/orders/${o.id}/track?token=${w.customers[1]!.token}`)).status).toBe(403);
  });

  it("customer sees snapshot, rider assignment, live location with a shrinking ETA, status changes, and end", async () => {
    const c = newCity();
    const w = await makeActors({ riders: 1, restaurants: 1, customers: 1, near: c });
    const rider = w.riders[0]!;
    await ping(rider, northOf(c, 40)); // far away until the test places it
    const o = await acceptedOrder(w.customers[0]!.token, w.restaurants[0]!);

    const s = openStream(`${base}/api/orders/${o.id}/track?token=${w.customers[0]!.token}`);
    const head = await s.ready;
    expect(head.status).toBe(200);
    expect((head as { headers: Headers }).headers.get("content-type")).toContain("text/event-stream");
    await waitFor(async () => s.events.some((e) => e.event === "snapshot"));
    const snap = s.events.find((e) => e.event === "snapshot")!.data;
    expect(snap).toMatchObject({ order_id: o.id, status: "ACCEPTED", rider_id: null });
    expect((snap.eta as { stage: string }).stage).toBe("PREPARING");
    expect(snap.promised_at).toBeTruthy();

    // READY -> dispatch -> rider accepts
    await ping(rider, northOf(o.pickup, 1.0));
    await setStatus(w.restaurants[0]!.token, o.id, "READY");
    await waitFor(async () => s.events.some((e) => e.event === "status" && e.data.status === "READY"));
    const [offer] = await waitFor(async () => (await offersOf(rider)).length > 0 && offersOf(rider));
    await api().post(`/api/riders/${rider.id}/offers/${offer!.offer_id}/accept`).set(auth(rider.token));
    await waitFor(async () => s.events.some((e) => e.event === "rider_assigned"));

    // Rider moves toward the restaurant: each ping arrives as a location event with a smaller ETA
    await ping(rider, northOf(o.pickup, 0.8));
    await ping(rider, northOf(o.pickup, 0.2));
    const locs = await waitFor(async () => {
      const l = s.events.filter((e) => e.event === "location");
      return l.length >= 2 && l;
    });
    const km = locs.map((l) => (l.data.eta as { remaining_km: number }).remaining_km);
    expect(km[km.length - 1]!).toBeLessThan(km[0]!);
    expect(locs[0]!.data).toMatchObject({ order_id: o.id, rider_id: rider.id });

    // Picked up -> on the way; delivered -> end of stream
    await setStatus(rider.token, o.id, "PICKED_UP");
    await waitFor(async () => s.events.some((e) => e.event === "status" && e.data.status === "PICKED_UP"));
    await ping(rider, { lat: o.pickup.lat + 0.001, lng: o.pickup.lng });
    await waitFor(async () => s.events.some((e) => e.event === "location" && (e.data.eta as { stage: string }).stage === "ON_THE_WAY"));
    await setStatus(rider.token, o.id, "DELIVERED");
    await waitFor(async () => s.events.some((e) => e.event === "end"));
    await waitFor(async () => s.isClosed());

    // after delivery, pings no longer go to this order
    const before = s.events.length;
    await ping(rider, northOf(o.pickup, 0.1));
    await new Promise((r) => setTimeout(r, 200));
    expect(s.events.length).toBe(before);
  });

  it("GET /api/orders/:id includes eta, rider_location and lateness", async () => {
    const c = newCity();
    const w = await makeActors({ riders: 0, restaurants: 1, customers: 1, near: c });
    const o = await acceptedOrder(w.customers[0]!.token, w.restaurants[0]!);
    const res = await api().get(`/api/orders/${o.id}`).set(auth(w.customers[0]!.token));
    expect(res.body.eta.stage).toBe("PREPARING");
    expect(res.body).toHaveProperty("rider_location", null);
    expect(res.body.is_late).toBe(false);
    expect(res.body.promised_at).toBeTruthy();
  });

  it("a stream opened on a delivered order gets the snapshot and then ends", async () => {
    const c = newCity();
    const w = await makeActors({ riders: 0, restaurants: 1, customers: 1, near: c });
    const o = await acceptedOrder(w.customers[0]!.token, w.restaurants[0]!);
    await pool.query("UPDATE orders SET status = 'DELIVERED', delivered_at = now() WHERE id = $1", [o.id]);
    const s = openStream(`${base}/api/orders/${o.id}/track?token=${w.customers[0]!.token}`);
    await s.ready;
    await waitFor(async () => s.isClosed());
    expect(s.events.map((e) => e.event)).toEqual(["snapshot", "end"]);
  });
});
