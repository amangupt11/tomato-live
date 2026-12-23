import express, { Router, type Request, type Response } from "express";
import { env } from "../../config/env.js";
import { errorResponses, registry, z } from "../../docs/zod.js";
import { AppError } from "../../utils/errors.js";
import { logger } from "../../utils/logger.js";
import { processPaymentEvent } from "./payments.service.js";
import { verifySignature } from "./signature.js";

export const paymentsRouter = Router();

const WebhookBody = z
  .object({
    id: z.string().min(1).max(200),
    type: z.string().min(1).max(100),
    data: z
      .object({
        order_id: z.uuid().optional(),
        amount: z.number().nonnegative().optional(),
      })
      .loose(),
  })
  .openapi("PaymentWebhookEvent");

// The webhook gets its own raw-body parser (the global JSON parser skips this path, see app.ts),
// so the signature is checked against the exact bytes the provider signed, BEFORE we parse anything.
paymentsRouter.post("/webhook", express.raw({ type: () => true, limit: "64kb" }), async (req: Request, res: Response) => {
  if (!env.WEBHOOK_SECRET) throw new AppError(503, "WEBHOOK_NOT_CONFIGURED", "WEBHOOK_SECRET is not set on this server");
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);

  const check = verifySignature(req.header("X-Signature"), raw, env.WEBHOOK_SECRET, env.WEBHOOK_TOLERANCE_S);
  if (!check.ok) {
    logger.warn({ reason: check.reason }, "payment webhook rejected");
    if (check.reason === "expired") {
      throw new AppError(400, "SIGNATURE_EXPIRED", `Signature timestamp is outside the ${env.WEBHOOK_TOLERANCE_S} s window (possible replay)`);
    }
    throw new AppError(401, "INVALID_SIGNATURE", "Webhook signature is missing or invalid");
  }

  let json: unknown;
  try {
    json = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new AppError(400, "INVALID_JSON", "Request body is not valid JSON");
  }
  const event = WebhookBody.parse(json);
  res.json(await processPaymentEvent(event, new Date(check.timestamp * 1000)));
});

registry.registerPath({
  method: "post",
  path: "/api/payments/webhook",
  tags: ["Payments"],
  summary: "Payment provider webhook (HMAC-signed)",
  description:
    "Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, \"<t>.<raw body>\")>`. " +
    "Bad or missing signature → 401 INVALID_SIGNATURE. Timestamp older than 5 min → 400 SIGNATURE_EXPIRED (replay). " +
    "Same event id again → 200 with duplicate:true, processed once. Amount must equal the order total (422 AMOUNT_MISMATCH). " +
    "On payment.succeeded the order becomes payment_status PAID, and only then can the restaurant accept it.",
  request: {
    headers: z.object({ "X-Signature": z.string().openapi({ example: "t=1766500000,v1=5f2b...e9" }) }),
    body: {
      content: {
        "application/json": {
          schema: WebhookBody,
          example: { id: "evt_123", type: "payment.succeeded", data: { order_id: "00000000-0000-0000-0000-000000000000", amount: 240 } },
        },
      },
    },
  },
  responses: {
    200: {
      description: "Processed (or duplicate)",
      content: {
        "application/json": {
          schema: z.object({ received: z.boolean(), event_id: z.string(), duplicate: z.boolean(), outcome: z.string().optional() }),
        },
      },
    },
    ...errorResponses(400, 401, 404, 422),
  },
});
