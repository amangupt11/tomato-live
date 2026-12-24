import { Router, type Request, type Response } from "express";
import { env } from "../../config/env.js";
import { pool } from "../../db/pool.js";
import { errorResponses, registry, z } from "../../docs/zod.js";
import { authenticate } from "../../middleware/auth.js";
import { rateLimit } from "../../middleware/rateLimit.js";
import { getSurge } from "../dispatch/surge.js";

export const restaurantsRouter = Router();
restaurantsRouter.use(authenticate(), rateLimit("api", env.RATE_LIMIT_DEFAULT_PER_MIN));

const Restaurant = z.object({ id: z.uuid(), name: z.string(), lat: z.number(), lng: z.number() }).openapi("Restaurant");

/** List restaurants (so a customer, or a tester, can find a restaurant_id to order from). */
restaurantsRouter.get("/", async (req: Request, res: Response) => {
  const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }).parse(req.query);
  const { rows } = await pool.query("SELECT id, name, lat, lng FROM restaurants ORDER BY created_at LIMIT $1", [limit]);
  res.json({ restaurants: rows });
});

/** Current surge state around a restaurant: waiting orders vs free riders, and the extra wait added to ETAs. */
restaurantsRouter.get("/:id/surge", async (req: Request, res: Response) => {
  const { id } = z.object({ id: z.uuid() }).parse(req.params);
  const { rows } = await pool.query<{ lat: number; lng: number }>("SELECT lat, lng FROM restaurants WHERE id = $1", [id]);
  if (!rows[0]) return res.status(404).json({ error: { code: "NOT_FOUND", message: "Restaurant not found", request_id: req.requestId } });
  const s = await getSurge(rows[0].lat, rows[0].lng);
  res.json(s ?? { active: false, note: "no dispatch activity measured in this area in the last 2 minutes" });
});

registry.registerPath({
  method: "get",
  path: "/api/restaurants",
  tags: ["Restaurants"],
  summary: "List restaurants (to find a restaurant_id)",
  security: [{ bearerAuth: [] }],
  request: { query: z.object({ limit: z.number().int().optional() }) },
  responses: { 200: { description: "Restaurants", content: { "application/json": { schema: z.object({ restaurants: z.array(Restaurant) }) } } }, ...errorResponses(401) },
});
registry.registerPath({
  method: "get",
  path: "/api/restaurants/{id}/surge",
  tags: ["Restaurants"],
  summary: "Surge state around a restaurant (waiting orders vs free riders, extra minutes added to ETAs)",
  security: [{ bearerAuth: [] }],
  request: { params: z.object({ id: z.uuid() }) },
  responses: { 200: { description: "Surge state", content: { "application/json": { schema: z.record(z.string(), z.unknown()) } } }, ...errorResponses(401, 404) },
});
