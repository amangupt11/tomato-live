import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pool } from "../src/db/pool.js";
import { redis } from "../src/lib/redis.js";
import { closeQueue } from "../src/modules/dispatch/queue.js";
import { auth, makeActors, newCity, paymentEvent, placeOrder, sendWebhook, setStatus } from "./helpers.js";
import { api } from "./helpers.js";

let a: Awaited<ReturnType<typeof makeActors>>;
beforeAll(async () => {
  a = await makeActors({ riders: 0, restaurants: 1, customers: 2, near: newCity() });
});
afterAll(async () => {
  await closeQueue();
  await pool.end();
  redis.disconnect();
});

const newOrder = async () => (await placeOrder(a.customers[0]!.token, a.restaurants[0]!.id)).body as { id: string; total: number };
const paymentStatus = async (id: string) => (await pool.query("SELECT payment_status FROM orders WHERE id = $1", [id])).rows[0].payment_status;

describe("payment webhook (M6)", () => {
  it("valid signed event marks the order PAID, and only then can the restaurant accept", async () => {
    const o = await newOrder();
    expect((await setStatus(a.restaurants[0]!.token, o.id, "ACCEPTED")).body.error.code).toBe("PAYMENT_PENDING");
    const res = await sendWebhook(paymentEvent(o.id, o.total));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ received: true, duplicate: false, outcome: "PAID" });
    expect(await paymentStatus(o.id)).toBe("PAID");
    expect((await setStatus(a.restaurants[0]!.token, o.id, "ACCEPTED")).status).toBe(200);
  });

  it("forged signatures are rejected with 401 and change nothing", async () => {
    const o = await newOrder();
    const ev = paymentEvent(o.id, o.total);
    const wrongSecret = await sendWebhook(ev, { secret: "whsec_attacker" });
    expect(wrongSecret.status).toBe(401);
    expect(wrongSecret.body.error.code).toBe("INVALID_SIGNATURE");
    // body changed after signing (amount tampered)
    const t = Math.floor(Date.now() / 1000);
    const goodHeader = (await import("../src/modules/payments/signature.js")).sign("whsec_aiopen_r2_test", t, JSON.stringify(ev));
    const tampered = await sendWebhook(null, { raw: JSON.stringify({ ...ev, data: { ...ev.data, amount: 1 } }), header: `t=${t},v1=${goodHeader}` });
    expect(tampered.status).toBe(401);
    expect((await sendWebhook(ev, { header: null })).status).toBe(401);
    expect((await sendWebhook(ev, { header: "garbage" })).status).toBe(401);
    expect((await sendWebhook(ev, { header: `t=${t},v1=${"0".repeat(64)}` })).status).toBe(401);
    expect(await paymentStatus(o.id)).toBe("PENDING");
  });

  it("replayed request with an old timestamp is rejected (400 SIGNATURE_EXPIRED)", async () => {
    const o = await newOrder();
    const res = await sendWebhook(paymentEvent(o.id, o.total), { t: Math.floor(Date.now() / 1000) - 600 });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("SIGNATURE_EXPIRED");
    expect(await paymentStatus(o.id)).toBe("PENDING");
  });

  it("the same event delivered twice is processed once", async () => {
    const o = await newOrder();
    const ev = paymentEvent(o.id, o.total);
    const first = await sendWebhook(ev);
    const second = await sendWebhook(ev);
    expect(first.body.duplicate).toBe(false);
    expect(second.status).toBe(200);
    expect(second.body.duplicate).toBe(true);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM order_events WHERE order_id = $1 AND type = 'PAYMENT_SUCCEEDED'", [o.id]);
    expect(rows[0].n).toBe(1);
  });

  it("10 parallel copies of one event: processed exactly once", async () => {
    const o = await newOrder();
    const ev = paymentEvent(o.id, o.total);
    const res = await Promise.all(Array.from({ length: 10 }, () => sendWebhook(ev)));
    expect(res.every((r) => r.status === 200)).toBe(true);
    expect(res.filter((r) => r.body.duplicate === false)).toHaveLength(1);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM payment_events WHERE event_id = $1", [ev.id]);
    expect(rows[0].n).toBe(1);
  });

  it("amount must equal the order total (422); a corrected retry of the same event id then succeeds", async () => {
    const o = await newOrder();
    const id = `evt_${randomUUID()}`;
    const bad = await sendWebhook(paymentEvent(o.id, o.total + 1, id));
    expect(bad.status).toBe(422);
    expect(bad.body.error.code).toBe("AMOUNT_MISMATCH");
    expect(await paymentStatus(o.id)).toBe("PENDING");
    const good = await sendWebhook(paymentEvent(o.id, o.total, id));
    expect(good.body.outcome).toBe("PAID");
  });

  it("unknown order -> 404; bad JSON with a valid signature -> 400; works without a Content-Type header", async () => {
    expect((await sendWebhook(paymentEvent(randomUUID(), 10))).status).toBe(404);
    expect((await sendWebhook(null, { raw: "{not json" })).body.error.code).toBe("INVALID_JSON");
    const o = await newOrder();
    const res = await sendWebhook(paymentEvent(o.id, o.total), { contentType: null });
    expect(res.body.outcome).toBe("PAID");
  });

  it("a second payment for an already-paid order is ALREADY_PAID; payment after cancel becomes REFUND_PENDING; other types are ignored", async () => {
    const o = await newOrder();
    await sendWebhook(paymentEvent(o.id, o.total));
    expect((await sendWebhook(paymentEvent(o.id, o.total))).body.outcome).toBe("ALREADY_PAID");

    const c = await newOrder();
    await api().post(`/api/orders/${c.id}/status`).set(auth(a.customers[0]!.token)).send({ status: "CANCELLED" });
    expect((await sendWebhook(paymentEvent(c.id, c.total))).body.outcome).toBe("REFUND_PENDING");
    expect(await paymentStatus(c.id)).toBe("REFUND_PENDING");

    const other = await sendWebhook({ id: `evt_${randomUUID()}`, type: "payment.refunded", data: {} });
    expect(other.body.outcome).toBe("IGNORED");
  });
});
