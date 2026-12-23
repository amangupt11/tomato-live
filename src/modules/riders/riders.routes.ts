import { Router } from "express";
import { env } from "../../config/env.js";
import { errorResponses, registry, z } from "../../docs/zod.js";
import { authenticate } from "../../middleware/auth.js";
import { rateLimit } from "../../middleware/rateLimit.js";
import { OrderSchema } from "../orders/orders.schemas.js";
import { ridersController } from "./riders.controller.js";
import { LocationBodyDoc, OfferSchema, RiderStatusSchema } from "./riders.schemas.js";

export const ridersRouter = Router();

ridersRouter.use(authenticate());
// Location pings get their own (higher) limit; a normal app sends 12 per minute.
ridersRouter.post("/:id/location", rateLimit("location", env.RATE_LIMIT_LOCATION_PER_MIN), ridersController.location);
ridersRouter.use(rateLimit("api", env.RATE_LIMIT_DEFAULT_PER_MIN));
ridersRouter.get("/:id", ridersController.status);
ridersRouter.get("/:id/offers", ridersController.offers);
ridersRouter.post("/:id/offers/:offerId/accept", ridersController.accept);
ridersRouter.post("/:id/offers/:offerId/reject", ridersController.reject);

const json = (schema: z.ZodType) => ({ content: { "application/json": { schema } } });
const riderParam = z.object({ id: z.uuid() });
const offerParams = z.object({ id: z.uuid(), offerId: z.uuid() });
const sec = [{ bearerAuth: [] }];

registry.registerPath({
  method: "post",
  path: "/api/riders/{id}/location",
  tags: ["Riders"],
  summary: "Rider location ping (every ~5 s). Stored in Redis GEO only.",
  description: "Only the rider themself. A rider silent for 60 s is offline and receives no offers.",
  security: sec,
  request: { params: riderParam, body: json(LocationBodyDoc) },
  responses: {
    200: { description: "Stored", ...json(z.object({ rider_id: z.uuid(), online: z.boolean(), received_at: z.string() })) },
    ...errorResponses(400, 401, 403, 429),
  },
});
registry.registerPath({
  method: "get",
  path: "/api/riders/{id}",
  tags: ["Riders"],
  summary: "Rider status: online/offline, last location, load (rider themself or admin)",
  security: sec,
  request: { params: riderParam },
  responses: { 200: { description: "Status", ...json(RiderStatusSchema) }, ...errorResponses(401, 403, 404) },
});
registry.registerPath({
  method: "get",
  path: "/api/riders/{id}/offers",
  tags: ["Riders"],
  summary: "Open delivery offers for this rider",
  security: sec,
  request: { params: riderParam },
  responses: { 200: { description: "Open offers", ...json(z.object({ offers: z.array(OfferSchema) })) }, ...errorResponses(401, 403) },
});
registry.registerPath({
  method: "post",
  path: "/api/riders/{id}/offers/{offerId}/accept",
  tags: ["Riders"],
  summary: "Accept an offer (within 30 s)",
  description:
    "Atomic: offer must be PENDING and not expired, order must be READY and unassigned, rider must be below capacity. " +
    "Late accept → 409 OFFER_EXPIRED (nothing assigned; the order has moved on). Accepting twice returns the same result.",
  security: sec,
  request: { params: offerParams },
  responses: {
    200: {
      description: "Assigned",
      ...json(z.object({ offer_id: z.uuid(), order_id: z.uuid(), status: z.literal("ACCEPTED"), order: OrderSchema })),
    },
    ...errorResponses(401, 403, 404, 409),
  },
});
registry.registerPath({
  method: "post",
  path: "/api/riders/{id}/offers/{offerId}/reject",
  tags: ["Riders"],
  summary: "Reject an offer; the order is offered to the next rider immediately",
  security: sec,
  request: { params: offerParams, body: json(z.object({ reason: z.string().optional() })) },
  responses: {
    200: { description: "Rejected", ...json(z.object({ offer_id: z.uuid(), order_id: z.uuid(), status: z.string() })) },
    ...errorResponses(401, 403, 404, 409),
  },
});
