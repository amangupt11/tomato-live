/**
 * Tomato Live simulator (G2): 200 orders, 100 moving riders, against any deployment.
 *
 *   npm run simulate                                   # local server, defaults below
 *   BASE_URL=https://<app>.onrender.com npm run simulate
 *
 * Settings (env vars):
 *   BASE_URL=http://localhost:3000   RIDERS=100   ORDERS=200   RESTAURANTS=10   CUSTOMERS=50
 *   WEBHOOK_SECRET=whsec_aiopen_r2_test   NEAR=21.1458,79.0882 (Nagpur)   SPREAD_KM=2
 *   PING_MS=5000         rider ping interval (real apps: 5 s)
 *   SPEED_KMH=30         rider movement speed (raise it to fast-forward the simulation)
 *   ORDER_WINDOW_S=60    orders are spread over this many seconds
 *   PREP_S=10            restaurant marks READY this long after accepting
 *   IGNORE_PCT=10        % of offers a rider ignores (to exercise the 30 s timeout)
 *   TIMEOUT_S=900        give up after this long
 *
 * What it checks (printed at the end):
 *   - every order assigned to exactly one rider (no double assignment)
 *   - no rider ever holding more than its capacity
 *   - time from READY to rider assigned (p50 / p95), deliveries completed, SSE events received
 *
 * After running against the LIVE site, clean up with POST /api/admin/cleanup (admin) so test orders
 * do not stay active.
 */
import { createHmac, randomUUID } from "node:crypto";

const cfg = {
  base: (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, ""),
  riders: Number(process.env.RIDERS ?? 100),
  orders: Number(process.env.ORDERS ?? 200),
  restaurants: Number(process.env.RESTAURANTS ?? 10),
  customers: Number(process.env.CUSTOMERS ?? 50),
  secret: process.env.WEBHOOK_SECRET ?? "whsec_aiopen_r2_test",
  // Default away from the big metro centres, so a run on the live site does not overlap the judges' test area.
  near: (process.env.NEAR ?? "21.1458,79.0882").split(",").map(Number) as [number, number],
  spreadKm: Number(process.env.SPREAD_KM ?? 2),
  pingMs: Number(process.env.PING_MS ?? 5000),
  speedKmh: Number(process.env.SPEED_KMH ?? 30),
  orderWindowS: Number(process.env.ORDER_WINDOW_S ?? 60),
  prepS: Number(process.env.PREP_S ?? 10),
  ignorePct: Number(process.env.IGNORE_PCT ?? 10),
  timeoutS: Number(process.env.TIMEOUT_S ?? 900),
};

type Pt = { lat: number; lng: number };
type Actor = { id: string; token: string };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const KM_PER_DEG = 111.2;
const distKm = (a: Pt, b: Pt) => {
  const dLat = (b.lat - a.lat) * KM_PER_DEG;
  const dLng = (b.lng - a.lng) * KM_PER_DEG * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot(dLat, dLng);
};
const randomNear = (c: Pt, km: number): Pt => {
  const r = km * Math.sqrt(Math.random());
  const t = Math.random() * 2 * Math.PI;
  return { lat: c.lat + (r * Math.sin(t)) / KM_PER_DEG, lng: c.lng + (r * Math.cos(t)) / (KM_PER_DEG * Math.cos((c.lat * Math.PI) / 180)) };
};
const step = (from: Pt, to: Pt, km: number): Pt => {
  const d = distKm(from, to);
  if (d <= km) return { ...to };
  const f = km / d;
  return { lat: from.lat + (to.lat - from.lat) * f, lng: from.lng + (to.lng - from.lng) * f };
};

const stats = {
  http: 0, httpErrors: 0, timeouts: 0, created: 0, paid: 0, ready: 0, assigned: 0, pickedUp: 0, delivered: 0,
  acceptOk: 0, accept409: 0, ignored: 0, batchedOffers: 0, sseEvents: 0, sseLocation: 0, doubleAssign: 0, capacityBreach: 0,
};
const assignMs: number[] = [];
const errors = new Map<string, number>();

async function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  stats.http++;
  try {
    const res = await fetch(cfg.base + path, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000), // never let one stuck request freeze a rider
    });
    const json = await res.json().catch(() => null);
    if (res.status >= 400) {
      const key = `${method} ${path.replace(/[0-9a-f-]{36}/g, ":id")} -> ${res.status} ${json?.error?.code ?? ""}`;
      errors.set(key, (errors.get(key) ?? 0) + 1);
      if (res.status >= 500) stats.httpErrors++;
    }
    return { status: res.status, body: json };
  } catch (err) {
    if ((err as Error).name === "TimeoutError") stats.timeouts++;
    stats.httpErrors++;
    errors.set(`network ${(err as Error).message}`, (errors.get(`network ${(err as Error).message}`) ?? 0) + 1);
    return { status: 0, body: null };
  }
}

// ---- shared state used for the safety checks -------------------------------------------------
interface OrderSim { id: string; total: number; pickup: Pt; delivery: Pt; restaurant: Actor; readyAt?: number; riders: Set<string> }
const orders = new Map<string, OrderSim>();

async function main() {
  const center = { lat: cfg.near[0], lng: cfg.near[1] };
  console.log(`Simulating against ${cfg.base}: ${cfg.riders} riders, ${cfg.orders} orders`);

  const actors = await call("POST", "/api/eval/actors", undefined, {
    riders: cfg.riders, restaurants: cfg.restaurants, customers: cfg.customers, near: center, rider_capacity: 2,
  });
  if (actors.status !== 201) throw new Error(`eval actors failed (${actors.status}): is EVAL_ENABLED=true? ${JSON.stringify(actors.body)}`);
  const riders: Array<Actor & { capacity: number }> = actors.body.riders;
  const restaurants: Actor[] = actors.body.restaurants;
  const customers: Actor[] = actors.body.customers;

  const deadline = Date.now() + cfg.timeoutS * 1000;
  const done = () => stats.delivered >= cfg.orders || Date.now() > deadline;

  // ---- riders: move, ping every PING_MS, take offers, pick up, deliver ----
  const riderLoop = async (r: Actor & { capacity: number }) => {
    let pos = randomNear(center, cfg.spreadKm);
    const carrying = new Map<string, { stage: "TO_RESTAURANT" | "TO_CUSTOMER"; o: OrderSim }>();
    const ignored = new Set<string>();
    await sleep(Math.random() * cfg.pingMs); // spread pings out
    while (!done()) {
      // move toward the current job (first order in the bag), else wander a little
      const job = [...carrying.values()][0];
      const target = job ? (job.stage === "TO_RESTAURANT" ? job.o.pickup : job.o.delivery) : randomNear(pos, 0.2);
      pos = step(pos, target, (cfg.speedKmh * cfg.pingMs) / 3_600_000);
      await call("POST", `/api/riders/${r.id}/location`, r.token, { lat: pos.lat, lng: pos.lng, speed_kmh: job ? cfg.speedKmh : 5 });

      // arrived somewhere?
      for (const [id, c] of carrying) {
        if (c.stage === "TO_RESTAURANT" && distKm(pos, c.o.pickup) < 0.05) {
          if ((await call("POST", `/api/orders/${id}/status`, r.token, { status: "PICKED_UP" })).status === 200) {
            stats.pickedUp++;
            c.stage = "TO_CUSTOMER";
          }
        } else if (c.stage === "TO_CUSTOMER" && distKm(pos, c.o.delivery) < 0.05) {
          if ((await call("POST", `/api/orders/${id}/status`, r.token, { status: "DELIVERED" })).status === 200) {
            stats.delivered++;
            carrying.delete(id);
          }
        }
      }

      // offers
      const offers = await call("GET", `/api/riders/${r.id}/offers`, r.token);
      for (const off of (offers.body?.offers ?? []) as Array<{ offer_id: string; order_id: string; batched_with?: string[] }>) {
        if (ignored.has(off.offer_id)) continue;
        if (off.batched_with?.length) stats.batchedOffers++;
        if (Math.random() * 100 < cfg.ignorePct) {
          ignored.add(off.offer_id);
          stats.ignored++;
          continue;
        }
        const acc = await call("POST", `/api/riders/${r.id}/offers/${off.offer_id}/accept`, r.token);
        if (acc.status === 200) {
          stats.acceptOk++;
          const o = orders.get(off.order_id);
          if (o) {
            o.riders.add(r.id);
            if (o.riders.size > 1) stats.doubleAssign++;
            if (o.readyAt) assignMs.push(Date.now() - o.readyAt);
            stats.assigned++;
            carrying.set(o.id, { stage: "TO_RESTAURANT", o });
            if (carrying.size > r.capacity) stats.capacityBreach++;
          }
        } else stats.accept409++;
      }
      await sleep(cfg.pingMs);
    }
  };

  // ---- customers + restaurants: place, pay (signed webhook), accept, READY after prep ----
  const orderFlow = async (i: number) => {
    await sleep((i / cfg.orders) * cfg.orderWindowS * 1000);
    const customer = customers[i % customers.length]!;
    const restaurant = restaurants[i % restaurants.length]!;
    const placed = await call(
      "POST", "/api/orders", customer.token,
      { restaurant_id: restaurant.id, items: [{ name: "Thali", price: 150 + (i % 5) * 20, qty: 1 + (i % 2) }], delivery: randomNear(center, cfg.spreadKm) },
      { "Idempotency-Key": `sim-${randomUUID()}` },
    );
    if (placed.status !== 201) return;
    stats.created++;
    const o: OrderSim = { id: placed.body.id, total: placed.body.total, pickup: placed.body.pickup, delivery: placed.body.delivery, restaurant, riders: new Set() };
    orders.set(o.id, o);

    const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: "payment.succeeded", data: { order_id: o.id, amount: o.total } });
    const t = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", cfg.secret).update(`${t}.${raw}`).digest("hex");
    if ((await call("POST", "/api/payments/webhook", undefined, raw, { "X-Signature": `t=${t},v1=${sig}` })).status !== 200) return;
    stats.paid++;
    if ((await call("POST", `/api/orders/${o.id}/status`, restaurant.token, { status: "ACCEPTED" })).status !== 200) return;
    await sleep(cfg.prepS * 1000);
    if ((await call("POST", `/api/orders/${o.id}/status`, restaurant.token, { status: "READY" })).status === 200) {
      o.readyAt = Date.now();
      stats.ready++;
    }
  };

  // ---- a few customers watch live tracking over SSE ----
  const watch = async (orderId: string, token: string) => {
    try {
      const res = await fetch(`${cfg.base}/api/orders/${orderId}/track?token=${encodeURIComponent(token)}`);
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = "";
      while (!done()) {
        const { value, done: end } = await reader.read();
        if (end) break;
        buf += dec.decode(value, { stream: true });
        for (let i = buf.indexOf("\n\n"); i >= 0; i = buf.indexOf("\n\n")) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (block.startsWith("id:")) stats.sseEvents++;
          if (block.includes("event: location")) stats.sseLocation++;
        }
      }
      await reader.cancel().catch(() => undefined);
    } catch {
      /* stream closed */
    }
  };

  const progress = setInterval(() => {
    console.log(
      `[${new Date().toISOString().slice(11, 19)}] created ${stats.created}  paid ${stats.paid}  ready ${stats.ready}  assigned ${stats.assigned}  picked ${stats.pickedUp}  delivered ${stats.delivered}  | sse ${stats.sseEvents}  http ${stats.http}  5xx/net ${stats.httpErrors}`,
    );
  }, 5000);

  const riderTasks = riders.map((r) => riderLoop(r));
  const orderTasks = Array.from({ length: cfg.orders }, (_, i) => orderFlow(i));
  // start watching the first 5 orders once they exist
  void (async () => {
    while (orders.size < 5 && !done()) await sleep(200);
    const first = [...orders.values()].slice(0, 5);
    first.forEach((o, i) => void watch(o.id, customers[i % customers.length]!.token));
  })();

  await Promise.all(orderTasks);
  await Promise.all(riderTasks);
  clearInterval(progress);

  // server-side cross-check of capacity for a sample of riders
  for (const r of riders.slice(0, 20)) {
    const st = await call("GET", `/api/riders/${r.id}`, r.token);
    if (st.body && st.body.active_orders > st.body.capacity) stats.capacityBreach++;
  }

  const pct = (p: number) => {
    const s = [...assignMs].sort((a, b) => a - b);
    return s.length ? `${(s[Math.min(s.length - 1, Math.floor(p * s.length))]! / 1000).toFixed(1)} s` : "n/a";
  };
  console.log("\n===== RESULT =====");
  console.log(JSON.stringify({ ...stats, assign_p50: pct(0.5), assign_p95: pct(0.95) }, null, 2));
  if (errors.size) {
    console.log("HTTP errors seen (expected ones include 409 OFFER_EXPIRED after ignored offers):");
    for (const [k, v] of [...errors].sort((a, b) => b[1] - a[1]).slice(0, 15)) console.log(`  ${v} x ${k}`);
  }
  const ok = stats.doubleAssign === 0 && stats.capacityBreach === 0 && stats.delivered === cfg.orders;
  console.log(ok ? "\nPASS: all delivered, zero double assignment, no capacity breach" : "\nCHECK: see numbers above");
  exitAfterFlush(ok ? 0 : 1);
}

/**
 * On Windows, terminal output is written asynchronously, so calling process.exit() right after
 * console.log() can quit before the text is shown. Wait until stdout has flushed, then exit.
 */
function exitAfterFlush(code: number) {
  process.stdout.write("", () => process.exit(code));
}

main().catch((err) => {
  console.error(err);
  exitAfterFlush(1);
});
