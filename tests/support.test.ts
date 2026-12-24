import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { pool } from "../src/db/pool.js";
import { redis } from "../src/lib/redis.js";
import { signToken } from "../src/modules/auth/jwt.js";
import { closeQueue } from "../src/modules/dispatch/queue.js";
import type { OrderEventRow, OrderRow } from "../src/modules/orders/orders.repository.js";
import { analyzeDelay } from "../src/modules/support/delay.js";
import { setSupportModelForTests, type SupportModel, type SupportTool } from "../src/modules/support/llm.js";
import { contradictsFacts } from "../src/modules/support/support.service.js";
import { acceptedOrder, api, auth, makeActors, newCity, placeOrder } from "./helpers.js";

let w: Awaited<ReturnType<typeof makeActors>>;
let adminToken: string;
beforeAll(async () => {
  w = await makeActors({ riders: 1, restaurants: 1, customers: 2, near: newCity() });
  const { rows } = await pool.query("INSERT INTO users (role, name) VALUES ('admin', 'Ops') RETURNING id");
  adminToken = signToken({ id: rows[0].id, role: "admin" });
});
afterEach(() => setSupportModelForTests(undefined));
afterAll(async () => {
  await closeQueue();
  await pool.end();
  redis.disconnect();
});

const askAs = (token: string, body: object) => api().post("/api/support/ask").set(auth(token)).send(body);
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

/** Fake models (the real Gemini API cannot be called from CI). */
const toolUser = (say: (results: Record<string, Record<string, unknown>>) => string): SupportModel => ({
  async answer(_q: string, tools: SupportTool[]) {
    const results: Record<string, Record<string, unknown>> = {};
    for (const t of tools) results[t.name] = await t.run();
    return { text: say(results), toolsUsed: tools.map((t) => t.name), model: "fake" };
  },
});

describe("delay classifier (unit)", () => {
  const base = {
    id: "o", customer_id: "c", restaurant_id: "r", rider_id: null, payment_status: "PAID", items: [], total: 100, currency: "INR",
    pickup_lat: 12.97, pickup_lng: 77.59, delivery_lat: 12.99, delivery_lng: 77.59, cancel_reason: null, updated_at: new Date(),
    paid_at: null, accepted_at: null, ready_at: null, assigned_at: null, picked_up_at: null, delivered_at: null, cancelled_at: null,
  } as unknown as OrderRow;
  const ev = (type: string) => ({ type }) as OrderEventRow;

  it("on time when every step is within its expected duration", () => {
    const o = { ...base, status: "ACCEPTED", created_at: minutesAgo(8), paid_at: minutesAgo(7), accepted_at: minutesAgo(5), promised_at: new Date(Date.now() + 20 * 60_000) } as OrderRow;
    const d = analyzeDelay(o, [], null);
    expect(d.is_late).toBe(false);
    expect(d.reason_code).toBe("ON_TRACK");
  });

  it("kitchen delay when food is not ready long after acceptance", () => {
    const o = { ...base, status: "ACCEPTED", created_at: minutesAgo(45), paid_at: minutesAgo(44), accepted_at: minutesAgo(42), promised_at: minutesAgo(10) } as OrderRow;
    const d = analyzeDelay(o, [], null);
    expect(d).toMatchObject({ is_late: true, reason_code: "KITCHEN_DELAY", slowest_phase: "KITCHEN" });
    expect(d.minutes_late).toBe(10);
  });

  it("no rider available vs riders declining", () => {
    const o = { ...base, status: "READY", created_at: minutesAgo(50), paid_at: minutesAgo(49), accepted_at: minutesAgo(48), ready_at: minutesAgo(33), promised_at: minutesAgo(5) } as OrderRow;
    expect(analyzeDelay(o, [ev("NO_RIDER_AVAILABLE")], null).reason_code).toBe("NO_RIDER_AVAILABLE");
    expect(analyzeDelay(o, [ev("OFFER_REJECTED"), ev("OFFER_EXPIRED")], null).reason_code).toBe("RIDERS_DECLINING");
  });

  it("rider offline while carrying the food", () => {
    const o = { ...base, status: "PICKED_UP", rider_id: "d", created_at: minutesAgo(90), paid_at: minutesAgo(89), accepted_at: minutesAgo(88), ready_at: minutesAgo(74), assigned_at: minutesAgo(73), picked_up_at: minutesAgo(65), promised_at: minutesAgo(30) } as OrderRow;
    expect(analyzeDelay(o, [], false).reason_code).toBe("RIDER_OFFLINE");
    expect(analyzeDelay(o, [], true).reason_code).toBe("DELIVERY_IN_TRANSIT_SLOW");
  });
});

describe("AI support (M7)", () => {
  it("without an AI model, answers from real data (rules) and returns DB facts", async () => {
    setSupportModelForTests(null);
    const o = await acceptedOrder(w.customers[0]!.token, w.restaurants[0]!);
    const res = await askAs(w.customers[0]!.token, { order_id: o.id, question: "where is my order?" });
    expect(res.status).toBe(200);
    expect(res.body.source).toBe("rules");
    expect(res.body.facts.status).toBe("ACCEPTED");
    expect(res.body.answer).toMatch(/preparing your food/);
    expect(res.body.answer).toMatch(/about \d+ minutes/);
  });

  it("with a model that calls the tools, the AI answer is used", async () => {
    setSupportModelForTests(toolUser((r) => `Your order is ${String(r.get_order_status!.status).toLowerCase()} and should arrive in about ${(r.get_live_location_and_eta!.eta as { minutes: number }).minutes} minutes.`));
    const o = await acceptedOrder(w.customers[0]!.token, w.restaurants[0]!);
    const res = await askAs(w.customers[0]!.token, { order_id: o.id, question: "where is my order?" });
    expect(res.body.source).toBe("ai");
    expect(res.body.answer).toMatch(/accepted/);
    expect(res.body.tools_used).toEqual(expect.arrayContaining(["get_order_status", "get_live_location_and_eta"]));
  });

  it("guardrail: an AI answer that invents a status is rejected and replaced by the rules answer", async () => {
    setSupportModelForTests(toolUser(() => "Good news, your order has been delivered!"));
    const o = await acceptedOrder(w.customers[0]!.token, w.restaurants[0]!);
    const res = await askAs(w.customers[0]!.token, { order_id: o.id, question: "where is my order?" });
    expect(res.body.source).toBe("rules");
    expect(res.body.fallback_reason).toMatch(/claims DELIVERED/);
    expect(res.body.answer).not.toMatch(/delivered/i);
  });

  it("an AI answer that did not read any data is rejected; a failing AI falls back to rules", async () => {
    setSupportModelForTests({ answer: async () => ({ text: "It is on the way!", toolsUsed: [], model: "fake" }) });
    const o = await acceptedOrder(w.customers[0]!.token, w.restaurants[0]!);
    expect((await askAs(w.customers[0]!.token, { order_id: o.id, question: "where?" })).body.fallback_reason).toMatch(/without reading real data/);
    setSupportModelForTests({ answer: async () => { throw new Error("429 RESOURCE_EXHAUSTED"); } });
    const res = await askAs(w.customers[0]!.token, { order_id: o.id, question: "where?" });
    expect(res.status).toBe(200);
    expect(res.body.source).toBe("rules");
    expect(res.body.fallback_reason).toMatch(/AI unavailable: 429/);
  });

  it("why is it late: explains the real reason", async () => {
    setSupportModelForTests(null);
    const o = await acceptedOrder(w.customers[0]!.token, w.restaurants[0]!);
    await pool.query(
      "UPDATE orders SET created_at = now() - interval '50 minutes', paid_at = now() - interval '49 minutes', accepted_at = now() - interval '47 minutes', promised_at = now() - interval '12 minutes' WHERE id = $1",
      [o.id],
    );
    const res = await askAs(w.customers[0]!.token, { order_id: o.id, question: "Why is my order late?" });
    expect(res.body.facts).toMatchObject({ is_late: true, delay_reason_code: "KITCHEN_DELAY" });
    expect(res.body.answer).toMatch(/12 minutes behind/);
    expect(res.body.answer).toMatch(/taking longer than usual to prepare/);
  });

  it("access rules: other customers 403; latest active order used when order_id is missing; admin needs order_id", async () => {
    setSupportModelForTests(null);
    const o = await acceptedOrder(w.customers[0]!.token, w.restaurants[0]!);
    expect((await askAs(w.customers[1]!.token, { order_id: o.id, question: "where?" })).status).toBe(403);
    const latest = (await placeOrder(w.customers[1]!.token, w.restaurants[0]!.id)).body.id;
    expect((await askAs(w.customers[1]!.token, { question: "where is my order?" })).body.order_id).toBe(latest);
    expect((await askAs(adminToken, { question: "where?" })).status).toBe(400);
    expect((await askAs(w.customers[0]!.token, { order_id: o.id })).status).toBe(400); // question required
  });

  it("ops: /api/support/delays lists late orders with a reason (admin only)", async () => {
    const o = await acceptedOrder(w.customers[0]!.token, w.restaurants[0]!);
    await pool.query("UPDATE orders SET accepted_at = now() - interval '40 minutes', promised_at = now() - interval '5 minutes' WHERE id = $1", [o.id]);
    expect((await api().get("/api/support/delays").set(auth(w.customers[0]!.token))).status).toBe(403);
    const res = await api().get("/api/support/delays").set(auth(adminToken));
    expect(res.status).toBe(200);
    const row = res.body.orders.find((x: { order_id: string }) => x.order_id === o.id);
    expect(row).toMatchObject({ is_late: true, reason_code: "KITCHEN_DELAY" });
    expect(res.body.by_reason.KITCHEN_DELAY).toBeGreaterThanOrEqual(1);
  });

  it("guardrail patterns", () => {
    const f = (status: string, riderAssigned = false, paid = true) => ({ status, riderAssigned, paid });
    expect(contradictsFacts("Your order has been delivered.", f("READY"))).toMatch(/DELIVERED/);
    expect(contradictsFacts("It will be delivered in about 10 minutes.", f("PICKED_UP"))).toBeNull();
    expect(contradictsFacts("Your order was cancelled.", f("ACCEPTED"))).toMatch(/CANCELLED/);
    expect(contradictsFacts("It is out for delivery.", f("READY"))).toMatch(/PICKED_UP/);
    expect(contradictsFacts("It has been delivered.", f("DELIVERED"))).toBeNull();
    // the real live answer that slipped through on Day 3: PLACED + payment pending, but "being prepared"
    expect(contradictsFacts("Your order is currently placed and is being prepared, with an estimated arrival in about 25 minutes.", f("PLACED", false, false))).toMatch(/PREPARING/);
    expect(contradictsFacts("The restaurant is preparing your food.", f("ACCEPTED"))).toBeNull();
    expect(contradictsFacts("A delivery partner has been assigned.", f("READY", false))).toMatch(/RIDER_ASSIGNED/);
    expect(contradictsFacts("A delivery partner has been assigned.", f("READY", true))).toBeNull();
    expect(contradictsFacts("Your payment has been received.", f("PLACED", false, false))).toMatch(/PAID/);
    expect(contradictsFacts("Your food is ready for pickup.", f("ACCEPTED"))).toMatch(/READY/);
  });
});
