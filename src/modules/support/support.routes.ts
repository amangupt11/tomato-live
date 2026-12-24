import { Router, type Request, type Response } from "express";
import { env } from "../../config/env.js";
import { errorResponses, registry, z } from "../../docs/zod.js";
import { authenticate, requireRole } from "../../middleware/auth.js";
import { rateLimit } from "../../middleware/rateLimit.js";
import { ask, lateOrders } from "./support.service.js";
import { getGemini } from "./llm.js";

export const supportRouter = Router();

type Raw = Record<string, unknown>;
const AskBody = z.preprocess(
  (raw) => (raw && typeof raw === "object" ? { order_id: (raw as Raw).order_id ?? (raw as Raw).orderId, question: (raw as Raw).question ?? (raw as Raw).message ?? (raw as Raw).query } : raw),
  z.object({
    order_id: z.uuid().optional(),
    question: z.string().trim().min(1).max(500),
  }),
);

supportRouter.use(authenticate());

supportRouter.post("/ask", rateLimit("support", env.RATE_LIMIT_SUPPORT_PER_MIN), async (req: Request, res: Response) => {
  res.json(await ask(req.user!, AskBody.parse(req.body)));
});

supportRouter.get("/delays", requireRole("admin"), rateLimit("api", env.RATE_LIMIT_DEFAULT_PER_MIN), async (req: Request, res: Response) => {
  const q = z
    .object({ limit: z.coerce.number().int().min(1).max(500).default(200), include_delivered: z.enum(["true", "false"]).default("false") })
    .parse(req.query);
  res.json(await lateOrders(q.limit, q.include_delivered === "true"));
});

// Admin: is Gemini working? ?probe=true sends one tiny real request to prove the key and model.
supportRouter.get("/ai-status", requireRole("admin"), async (req: Request, res: Response) => {
  const gemini = getGemini();
  if (!gemini) return res.json({ configured: false, note: "GEMINI_API_KEY is not set; support uses rule-based answers" });
  const probe = req.query.probe === "true" ? await gemini.probe() : undefined;
  res.json({ ...gemini.status, ...(probe ? { probe } : {}) });
});

const Facts = z.object({
  status: z.string(),
  payment_status: z.string(),
  eta: z.object({ eta_at: z.string().nullable(), minutes: z.number().nullable(), stage: z.string() }).loose(),
  promised_at: z.string().nullable(),
  is_late: z.boolean(),
  minutes_late: z.number(),
  delay_reason_code: z.string(),
  delay_reason: z.string(),
});

registry.registerPath({
  method: "post",
  path: "/api/support/ask",
  tags: ["AI support"],
  summary: "Ask about an order: \"where is my order?\", \"why is it late?\"",
  description:
    "Gemini answers ONLY through tool calls that read the real order (status, timeline, rider location/ETA, delay analysis). " +
    "Tools are bound to the one order the caller may see, so the model cannot read other orders. " +
    "A guardrail rejects answers that contradict the real status; then a rule-based answer from the same data is returned (source: rules). " +
    "`facts` always comes from the database, never from the model. If order_id is omitted, the customer's latest active order is used.",
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      content: {
        "application/json": {
          schema: z.object({ order_id: z.uuid().optional(), question: z.string() }).openapi("SupportAskBody"),
          example: { order_id: "00000000-0000-0000-0000-000000000000", question: "Why is my order late?" },
        },
      },
    },
  },
  responses: {
    200: {
      description: "Answer",
      content: {
        "application/json": {
          schema: z.object({
            order_id: z.uuid(),
            question: z.string(),
            answer: z.string(),
            source: z.enum(["ai", "rules"]),
            model: z.string().optional(),
            tools_used: z.array(z.string()),
            fallback_reason: z.string().optional(),
            facts: Facts,
          }),
        },
      },
    },
    ...errorResponses(400, 401, 403, 404, 429),
  },
});

registry.registerPath({
  method: "get",
  path: "/api/support/ai-status",
  tags: ["AI support"],
  summary: "Admin: which Gemini model is in use and whether it works (?probe=true sends one tiny test request)",
  security: [{ bearerAuth: [] }],
  request: { query: z.object({ probe: z.enum(["true", "false"]).optional() }) },
  responses: { 200: { description: "AI status", content: { "application/json": { schema: z.record(z.string(), z.unknown()) } } }, ...errorResponses(401, 403) },
});

registry.registerPath({
  method: "get",
  path: "/api/support/delays",
  tags: ["AI support"],
  summary: "Ops: late orders with a classified delay reason (admin)",
  description:
    "Reason codes: PAYMENT_PENDING, RESTAURANT_NOT_RESPONDING, KITCHEN_DELAY, NO_RIDER_AVAILABLE, RIDERS_DECLINING, RIDER_ASSIGNMENT_SLOW, " +
    "RIDER_OFFLINE, RIDER_DELAYED_TO_RESTAURANT, DELIVERY_IN_TRANSIT_SLOW. Each phase's expected vs actual minutes is included.",
  security: [{ bearerAuth: [] }],
  request: { query: z.object({ limit: z.number().int().optional(), include_delivered: z.enum(["true", "false"]).optional() }) },
  responses: {
    200: {
      description: "Late orders",
      content: { "application/json": { schema: z.object({ generated_at: z.string(), count: z.number(), by_reason: z.record(z.string(), z.number()), orders: z.array(z.unknown()) }) } },
    },
    ...errorResponses(401, 403),
  },
});
