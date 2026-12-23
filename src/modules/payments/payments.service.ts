import { withTransaction } from "../../db/pool.js";
import { domainEvents } from "../../lib/domainEvents.js";
import { AppError } from "../../utils/errors.js";
import { ordersRepo, type OrderRow } from "../orders/orders.repository.js";

export interface WebhookEvent {
  id: string;
  type: string;
  data: { order_id?: string; amount?: number };
}

export type Outcome = "PAID" | "ALREADY_PAID" | "REFUND_PENDING" | "IGNORED";

const cents = (n: number) => Math.round(n * 100);

/**
 * Process one VERIFIED webhook event, exactly once.
 * 1. INSERT the event id. If it already exists -> duplicate, return 200 and do nothing.
 *    (If the same event arrives twice at the same moment, the second INSERT waits on the
 *    primary key until the first commits, then sees the conflict. So it can never run twice.)
 * 2. Lock the order row, check the amount equals the order total.
 * 3. Mark PAID (or REFUND_PENDING if the customer already cancelled).
 * Everything is one transaction: if anything fails (unknown order, wrong amount) nothing is stored,
 * so a corrected retry from the provider can still succeed.
 */
export async function processPaymentEvent(event: WebhookEvent, signedAt: Date) {
  const result = await withTransaction(async (tx) => {
    const ins = await tx.query(
      `INSERT INTO payment_events (event_id, type, order_id, amount, outcome, signed_at)
       VALUES ($1, $2, NULL, $3, 'IGNORED', $4) ON CONFLICT (event_id) DO NOTHING`,
      [event.id, event.type, event.data.amount ?? null, signedAt],
    );
    if (ins.rowCount === 0) return { duplicate: true as const };

    if (event.type !== "payment.succeeded") return { duplicate: false as const, outcome: "IGNORED" as Outcome };

    const orderId = event.data.order_id;
    if (!orderId) throw new AppError(400, "VALIDATION_ERROR", "data.order_id is required");
    const order = await ordersRepo.findByIdForUpdate(tx, orderId);
    if (!order) throw new AppError(404, "ORDER_NOT_FOUND", "No order with this id");
    if (typeof event.data.amount !== "number" || cents(event.data.amount) !== cents(Number(order.total))) {
      throw new AppError(422, "AMOUNT_MISMATCH", "Paid amount does not match the order total", {
        expected: Number(order.total),
        received: event.data.amount ?? null,
      });
    }

    let outcome: Outcome;
    let updated: OrderRow = order;
    if (order.payment_status === "PAID" || order.payment_status === "REFUND_PENDING") {
      outcome = "ALREADY_PAID"; // a different event id for an order that is already paid
    } else if (order.status === "CANCELLED") {
      outcome = "REFUND_PENDING"; // money arrived after the customer cancelled -> must be refunded
      updated = (await tx.query<OrderRow>("UPDATE orders SET payment_status = 'REFUND_PENDING', paid_at = now(), updated_at = now() WHERE id = $1 RETURNING *", [orderId])).rows[0]!;
    } else {
      outcome = "PAID";
      updated = (await tx.query<OrderRow>("UPDATE orders SET payment_status = 'PAID', paid_at = now(), updated_at = now() WHERE id = $1 RETURNING *", [orderId])).rows[0]!;
    }
    await tx.query("UPDATE payment_events SET order_id = $2, outcome = $3 WHERE event_id = $1", [event.id, orderId, outcome]);
    if (outcome !== "ALREADY_PAID") {
      await ordersRepo.addEvent(tx, {
        orderId,
        type: outcome === "PAID" ? "PAYMENT_SUCCEEDED" : "PAYMENT_AFTER_CANCEL",
        data: { event_id: event.id, amount: event.data.amount },
      });
    }
    return { duplicate: false as const, outcome, order: updated };
  });

  if (result.duplicate) return { received: true, event_id: event.id, duplicate: true };
  if (result.outcome === "PAID" && result.order) {
    domainEvents.emit("order.payment_succeeded", { order: result.order });
  }
  return { received: true, event_id: event.id, duplicate: false, outcome: result.outcome };
}
