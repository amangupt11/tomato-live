import { Router } from "express";
import { env } from "../../config/env.js";
import { authenticate, requireRole } from "../../middleware/auth.js";
import { rateLimit } from "../../middleware/rateLimit.js";
import { errorResponses, registry, z } from "../../docs/zod.js";
import { ordersController } from "./orders.controller.js";
import { CreateOrderDoc, OrderSchema, StatusBodyDoc } from "./orders.schemas.js";

export const ordersRouter = Router();

ordersRouter.use(authenticate(), rateLimit("api", env.RATE_LIMIT_DEFAULT_PER_MIN));
ordersRouter.post("/", requireRole("customer"), ordersController.create);
ordersRouter.get("/", ordersController.list);
ordersRouter.get("/:id", ordersController.get);
ordersRouter.post("/:id/status", requireRole("restaurant", "rider", "customer", "admin"), ordersController.changeStatus);

const json = (schema: z.ZodType) => ({ content: { "application/json": { schema } } });
const idParam = z.object({ id: z.uuid() });

registry.registerPath({
  method: "post",
  path: "/api/orders",
  tags: ["Orders"],
  summary: "Place an order (customer). Idempotent with the Idempotency-Key header.",
  description:
    "Sending the same Idempotency-Key with the same body returns the same order (header Idempotent-Replayed: true). " +
    "Same key with a different body returns 422 IDEMPOTENCY_KEY_REUSED. The order starts as PLACED with payment PENDING.",
  security: [{ bearerAuth: [] }],
  request: { headers: z.object({ "Idempotency-Key": z.string().openapi({ example: "order-7f3c2a" }) }), body: json(CreateOrderDoc) },
  responses: { 201: { description: "Created (or replayed)", ...json(OrderSchema) }, ...errorResponses(400, 401, 403, 422, 429) },
});
registry.registerPath({
  method: "get",
  path: "/api/orders",
  tags: ["Orders"],
  summary: "List my orders (customer/restaurant/rider) or all orders (admin)",
  security: [{ bearerAuth: [] }],
  request: { query: z.object({ limit: z.number().int().optional() }) },
  responses: { 200: { description: "Orders", ...json(z.object({ orders: z.array(OrderSchema) })) }, ...errorResponses(401) },
});
registry.registerPath({
  method: "get",
  path: "/api/orders/{id}",
  tags: ["Orders"],
  summary: "Get one order with its timeline",
  security: [{ bearerAuth: [] }],
  request: { params: idParam },
  responses: { 200: { description: "Order", ...json(OrderSchema) }, ...errorResponses(400, 401, 403, 404) },
});
registry.registerPath({
  method: "post",
  path: "/api/orders/{id}/status",
  tags: ["Orders"],
  summary: "Move an order to its next status",
  description:
    "Legal moves only: PLACED→ACCEPTED (restaurant, after payment) → READY (restaurant) → PICKED_UP (assigned rider) → DELIVERED (assigned rider). " +
    "Cancel: customer while PLACED; restaurant while PLACED/ACCEPTED; admin before pickup. Illegal moves return 409 INVALID_TRANSITION.",
  security: [{ bearerAuth: [] }],
  request: { params: idParam, body: json(StatusBodyDoc) },
  responses: { 200: { description: "Updated order", ...json(OrderSchema) }, ...errorResponses(400, 401, 403, 404, 409) },
});
