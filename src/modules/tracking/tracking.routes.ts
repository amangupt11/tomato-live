import { Router, type Request, type Response } from "express";
import { pool } from "../../db/pool.js";
import { errorResponses, registry, z } from "../../docs/zod.js";
import { authenticate } from "../../middleware/auth.js";
import { AppError, Errors } from "../../utils/errors.js";
import { ordersRepo } from "../orders/orders.repository.js";
import { isParticipant } from "../orders/stateMachine.js";
import { canAccept, open, send } from "./sseGateway.js";
import { liveView } from "./tracking.service.js";

export const trackingRouter = Router();

/**
 * GET /api/orders/:id/track  (Server-Sent Events)
 * Auth: "Authorization: Bearer <jwt>" or "?token=<jwt>" (browsers' EventSource cannot send headers).
 * Events: snapshot (on connect), status, payment, rider_assigned, location (every rider ping, with ETA), end.
 */
trackingRouter.get("/:id/track", authenticate({ allowQueryToken: true }), async (req: Request, res: Response) => {
  const { id } = z.object({ id: z.uuid() }).parse(req.params);
  const order = await ordersRepo.findById(pool, id);
  if (!order) throw Errors.notFound("Order");
  if (!isParticipant(order, req.user!)) throw Errors.forbidden("This order does not belong to you");
  const allowed = canAccept(id);
  if (!allowed.ok) throw new AppError(429, "TOO_MANY_STREAMS", allowed.reason);

  const cleanup = await open(id, res);
  // res "close" fires when the client disconnects or we end the stream: then we stop sending to it.
  res.on("close", cleanup);
  send(res, "snapshot", await liveView(order));
  if (order.status === "DELIVERED" || order.status === "CANCELLED") {
    send(res, "end", { order_id: id, status: order.status });
    res.end();
    cleanup();
  }
});

registry.registerPath({
  method: "get",
  path: "/api/orders/{id}/track",
  tags: ["Tracking"],
  summary: "Live tracking stream (Server-Sent Events)",
  description:
    "Content-Type text/event-stream. Auth with the Authorization header or ?token=<jwt>. " +
    "Events: `snapshot` (on connect: status, rider_location, eta, promised_at, is_late), `status`, `payment`, `rider_assigned`, " +
    "`location` (each rider ping: lat, lng, eta), and `end` (when DELIVERED or CANCELLED). A comment heartbeat is sent every 15 s.\n\n" +
    "Browser example: `new EventSource('/api/orders/<id>/track?token=<jwt>').addEventListener('location', e => console.log(JSON.parse(e.data)))`",
  security: [{ bearerAuth: [] }],
  request: { params: z.object({ id: z.uuid() }), query: z.object({ token: z.string().optional() }) },
  responses: {
    200: { description: "Event stream", content: { "text/event-stream": { schema: z.string() } } },
    ...errorResponses(401, 403, 404, 429),
  },
});
