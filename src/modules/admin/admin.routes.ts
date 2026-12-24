import { Router, type Request, type Response } from "express";
import { env } from "../../config/env.js";
import { errorResponses, registry, z } from "../../docs/zod.js";
import { authenticate, requireRole } from "../../middleware/auth.js";
import { rateLimit } from "../../middleware/rateLimit.js";
import { cleanupStale } from "./admin.service.js";

export const adminRouter = Router();
adminRouter.use(authenticate(), requireRole("admin"), rateLimit("api", env.RATE_LIMIT_DEFAULT_PER_MIN));

const CleanupBody = z
  .object({
    older_than_minutes: z.number().int().min(0).max(100_000).default(60),
    dry_run: z.boolean().default(false),
  })
  .openapi("CleanupBody");

adminRouter.post("/cleanup", async (req: Request, res: Response) => {
  const { older_than_minutes, dry_run } = CleanupBody.parse(req.body ?? {});
  res.json(await cleanupStale(older_than_minutes, dry_run));
});

registry.registerPath({
  method: "post",
  path: "/api/admin/cleanup",
  tags: ["Admin"],
  summary: "Cancel stale unfinished orders (test data) and repair rider loads",
  description:
    "Cancels every order that is not DELIVERED/CANCELLED and older than `older_than_minutes` (default 60), closes their open offers, " +
    "and recomputes each rider's active order count from the orders table. Nothing is deleted. `dry_run: true` only counts.",
  security: [{ bearerAuth: [] }],
  request: { body: { content: { "application/json": { schema: CleanupBody, example: { older_than_minutes: 60, dry_run: true } } } } },
  responses: {
    200: { description: "Result", content: { "application/json": { schema: z.record(z.string(), z.unknown()) } } },
    ...errorResponses(400, 401, 403),
  },
});
