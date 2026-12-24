import { pool } from "../../db/pool.js";
import { AppError, Errors } from "../../utils/errors.js";
import { logger } from "../../utils/logger.js";
import type { AuthUser } from "../auth/auth.types.js";
import { ordersRepo, type OrderEventRow, type OrderRow } from "../orders/orders.repository.js";
import { isParticipant } from "../orders/stateMachine.js";
import { isOnlineAt, lastSeen } from "../riders/locationStore.js";
import { liveView } from "../tracking/tracking.service.js";
import { analyzeDelay, type DelayAnalysis } from "./delay.js";
import { getSupportModel, type SupportTool } from "./llm.js";

/** All facts about one order, read once from Postgres/Redis. Tools, rules and the guardrail use this same object. */
async function collectFacts(order: OrderRow) {
  const [events, live, seen] = await Promise.all([
    ordersRepo.events(pool, order.id),
    liveView(order),
    order.rider_id ? lastSeen(order.rider_id) : Promise.resolve(null),
  ]);
  const riderOnline = order.rider_id ? isOnlineAt(seen) : null;
  const delay = analyzeDelay(order, events, riderOnline);
  return { order, events, live, riderOnline, delay };
}
type Facts = Awaited<ReturnType<typeof collectFacts>>;

const STATUS_TEXT: Record<string, string> = {
  PLACED: "has been placed and is waiting for payment confirmation and the restaurant",
  ACCEPTED: "has been accepted and the restaurant is preparing your food",
  READY: "is ready at the restaurant",
  PICKED_UP: "has been picked up and is on the way to you",
  DELIVERED: "has been delivered",
  CANCELLED: "was cancelled",
};

/** Deterministic answer built only from facts (used when the AI is unavailable or its answer fails the guardrail). */
export function ruleAnswer(question: string, f: Facts): string {
  const o = f.order;
  const parts: string[] = [];
  let where = `Your order ${STATUS_TEXT[o.status] ?? `is ${o.status}`}.`;
  if (o.status === "PLACED" && o.payment_status === "PAID") where = "Your order is paid and waiting for the restaurant to accept it.";
  if (o.status === "READY") where += o.rider_id ? " A delivery partner is heading to the restaurant to collect it." : " We are finding a delivery partner for it.";
  parts.push(where);
  if (f.live.eta.minutes && o.status !== "DELIVERED" && o.status !== "CANCELLED") parts.push(`Expected arrival: in about ${f.live.eta.minutes} minutes.`);

  const asksWhy = /late|delay|why|slow|taking (so )?long|still|waiting/i.test(question);
  if (o.status !== "CANCELLED" && (asksWhy || f.delay.is_late)) {
    if (f.delay.is_late) parts.push(`It is running about ${f.delay.minutes_late} minutes behind the promised time. Reason: ${f.delay.reason.toLowerCase()}.`);
    else if (f.delay.reason_code !== "ON_TRACK") parts.push(`It is not late yet, but one step is slower than usual: ${f.delay.reason.toLowerCase()}.`);
    else parts.push("It is not late: every step is on schedule.");
  }
  return parts.join(" ");
}

/** Plain meaning of each status, given to the AI so it never has to interpret a status code itself. */
export const STATUS_MEANING: Record<string, string> = {
  PLACED: "Order placed. Waiting for payment confirmation and for the restaurant to accept. The food is NOT being prepared yet.",
  ACCEPTED: "The restaurant accepted the order and is preparing the food. No delivery partner yet.",
  READY: "The food is ready at the restaurant. A delivery partner is being found or is going to the restaurant. Not picked up yet.",
  PICKED_UP: "The delivery partner has the food and is on the way to the customer.",
  DELIVERED: "The order has been delivered.",
  CANCELLED: "The order was cancelled.",
};

/**
 * Guardrail: reject an AI answer that claims something the real data does not support,
 * e.g. "being prepared" while the order is only PLACED, or "delivered" while READY.
 * Then the rule-based answer (built from the same facts) is used instead.
 */
const CLAIMS: Array<{ claim: string; pattern: RegExp; allowed: (f: { status: string; riderAssigned: boolean; paid: boolean }) => boolean }> = [
  { claim: "DELIVERED", pattern: /\b(has been|was|is|got)\s+(successfully\s+)?delivered\b|\bdelivery (is |was )?complete/i, allowed: (f) => f.status === "DELIVERED" },
  { claim: "CANCELLED", pattern: /\b(has been|was|is)\s+cancel+ed\b/i, allowed: (f) => f.status === "CANCELLED" },
  { claim: "PICKED_UP", pattern: /\b(has been|was)\s+picked up\b|\bout for delivery\b|\bon (its|the) way to you\b/i, allowed: (f) => f.status === "PICKED_UP" },
  {
    claim: "PREPARING",
    pattern: /\b(is|are|being|currently)\s+(being\s+)?(prepared|cooked|made)\b|\bpreparing (your|the) (food|order|meal)\b|\bin the kitchen\b/i,
    allowed: (f) => f.status === "ACCEPTED",
  },
  { claim: "READY", pattern: /\b(is|was) (now )?ready (at|for)\b|\bready for pick-?up\b/i, allowed: (f) => f.status === "READY" },
  {
    claim: "RIDER_ASSIGNED",
    pattern: /\b(delivery partner|rider|driver)\s+(has been|was|is)\s+assigned\b|\bassigned (a|your) (delivery partner|rider)\b/i,
    allowed: (f) => f.riderAssigned,
  },
  { claim: "PAID", pattern: /\bpayment (has been |was |is )?(received|confirmed|successful|complete)\b/i, allowed: (f) => f.paid },
];
export function contradictsFacts(text: string, facts: { status: string; riderAssigned: boolean; paid: boolean }): string | null {
  for (const c of CLAIMS) if (c.pattern.test(text) && !c.allowed(facts)) return `claims ${c.claim} but order is ${facts.status}`;
  return null;
}

async function resolveOrder(user: AuthUser, orderId?: string): Promise<OrderRow> {
  if (orderId) {
    const o = await ordersRepo.findById(pool, orderId);
    if (!o) throw Errors.notFound("Order");
    if (!isParticipant(o, user)) throw Errors.forbidden("This order does not belong to you");
    return o;
  }
  if (user.role !== "customer") throw Errors.badRequest("order_id is required");
  const { rows } = await pool.query<OrderRow>(
    `SELECT * FROM orders WHERE customer_id = $1
     ORDER BY (status NOT IN ('DELIVERED', 'CANCELLED')) DESC, created_at DESC LIMIT 1`,
    [user.id],
  );
  if (!rows[0]) throw new AppError(404, "NO_ORDERS", "You have no orders yet");
  return rows[0];
}

function toolsFor(f: Facts): SupportTool[] {
  const o = f.order;
  return [
    {
      name: "get_order_status",
      description: "Current status of the customer's order, payment status, items, total, and key timestamps.",
      run: async () => ({
        status: o.status,
        status_meaning: STATUS_MEANING[o.status],
        payment_status: o.payment_status,
        total: Number(o.total),
        items: o.items,
        placed_at: o.created_at.toISOString(),
        accepted_at: o.accepted_at?.toISOString() ?? null,
        ready_at: o.ready_at?.toISOString() ?? null,
        rider_assigned: Boolean(o.rider_id),
        picked_up_at: o.picked_up_at?.toISOString() ?? null,
        delivered_at: o.delivered_at?.toISOString() ?? null,
        cancel_reason: o.cancel_reason,
      }),
    },
    {
      name: "get_order_timeline",
      description: "Chronological list of everything that happened to the order (payments, status changes, rider offers).",
      run: async () => ({ events: f.events.map((e: OrderEventRow) => ({ type: e.type, to_status: e.to_status, at: e.created_at.toISOString() })) }),
    },
    {
      name: "get_live_location_and_eta",
      description: "Delivery partner's last known location, whether their app is online, and the estimated arrival time.",
      run: async () => ({ rider_assigned: Boolean(o.rider_id), rider_online: f.riderOnline, rider_location: f.live.rider_location, eta: f.live.eta }),
    },
    {
      name: "get_delay_analysis",
      description: "Whether the order is late versus the promised time, by how many minutes, and the main reason.",
      run: async () => ({
        is_late: f.delay.is_late,
        minutes_late: f.delay.minutes_late,
        promised_at: f.delay.promised_at,
        reason: f.delay.reason,
        slowest_step: f.delay.slowest_phase,
      }),
    },
  ];
}

export async function ask(user: AuthUser, input: { order_id?: string; question: string }) {
  const order = await resolveOrder(user, input.order_id);
  const facts = await collectFacts(order);

  let answer = "";
  let source: "ai" | "rules" = "rules";
  let toolsUsed: string[] = [];
  let model: string | undefined;
  let fallbackReason: string | undefined;

  const llm = getSupportModel();
  if (llm) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12_000);
    try {
      const out = await llm.answer(input.question, toolsFor(facts), ctrl.signal);
      const problem =
        out.toolsUsed.length === 0
          ? "answered without reading real data"
          : !out.text
            ? "empty answer"
            : contradictsFacts(out.text, { status: order.status, riderAssigned: Boolean(order.rider_id), paid: order.payment_status === "PAID" });
      if (problem) fallbackReason = `AI answer rejected: ${problem}`;
      else {
        answer = out.text;
        source = "ai";
        toolsUsed = out.toolsUsed;
        model = out.model;
      }
    } catch (err) {
      fallbackReason = `AI unavailable: ${(err as Error).message.slice(0, 120)}`;
    } finally {
      clearTimeout(timer);
    }
    if (fallbackReason) logger.warn({ orderId: order.id, fallbackReason }, "support fell back to rules");
  } else {
    fallbackReason = "AI not configured";
  }
  if (!answer) answer = ruleAnswer(input.question, facts);

  return {
    order_id: order.id,
    question: input.question,
    answer,
    source,
    ...(model ? { model } : {}),
    tools_used: toolsUsed,
    ...(fallbackReason ? { fallback_reason: fallbackReason } : {}),
    // The authoritative facts, straight from the database (never from the model):
    facts: {
      status: order.status,
      payment_status: order.payment_status,
      eta: facts.live.eta,
      promised_at: facts.delay.promised_at,
      is_late: facts.delay.is_late,
      minutes_late: facts.delay.minutes_late,
      delay_reason_code: facts.delay.reason_code,
      delay_reason: facts.delay.reason,
    },
  };
}

/** Ops view: active orders past their promised time, each with a classified reason, plus counts per reason. */
export async function lateOrders(limit = 200, includeRecentDelivered = false) {
  const { rows } = await pool.query<OrderRow>(
    `SELECT * FROM orders
     WHERE promised_at IS NOT NULL AND (
       (status NOT IN ('DELIVERED', 'CANCELLED') AND promised_at < now())
       OR ($2 AND status = 'DELIVERED' AND delivered_at > promised_at AND delivered_at > now() - interval '24 hours')
     )
     ORDER BY promised_at LIMIT $1`,
    [limit, includeRecentDelivered],
  );
  const ids = rows.map((r) => r.id);
  const { rows: evs } = ids.length
    ? await pool.query<OrderEventRow>("SELECT * FROM order_events WHERE order_id = ANY($1) ORDER BY id", [ids])
    : { rows: [] as OrderEventRow[] };
  const byOrder = new Map<string, OrderEventRow[]>();
  for (const e of evs) byOrder.set(e.order_id, [...(byOrder.get(e.order_id) ?? []), e]);

  const out: Array<{ order_id: string; status: string; rider_id: string | null; restaurant_id: string } & DelayAnalysis> = [];
  for (const o of rows) {
    const online = o.rider_id ? isOnlineAt(await lastSeen(o.rider_id)) : null;
    out.push({ order_id: o.id, status: o.status, rider_id: o.rider_id, restaurant_id: o.restaurant_id, ...analyzeDelay(o, byOrder.get(o.id) ?? [], online) });
  }
  const by_reason: Record<string, number> = {};
  for (const o of out) by_reason[o.reason_code] = (by_reason[o.reason_code] ?? 0) + 1;
  return { generated_at: new Date().toISOString(), count: out.length, by_reason, orders: out };
}
