import { Router, type Request, type Response } from "express";
import { env } from "../../config/env.js";
import { errorResponses, registry, z } from "../../docs/zod.js";
import { Errors } from "../../utils/errors.js";
import { createActors } from "./eval.service.js";

export const evalRouter = Router();

const count = z.number().int().min(0).max(1000).default(0);
const CreateActorsBody = z
  .object({
    riders: count,
    restaurants: count,
    customers: count,
    near: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) }),
    rider_capacity: z.number().int().min(1).max(5).default(2),
  })
  .openapi("EvalActorsBody");

const Actor = z.object({ id: z.uuid(), token: z.string() });
const ActorsResponse = z
  .object({ riders: z.array(Actor.extend({ capacity: z.number() })), restaurants: z.array(Actor), customers: z.array(Actor) })
  .openapi("EvalActorsResponse");

// Behaves as if the route does not exist unless EVAL_ENABLED=true on the deployment.
evalRouter.use((_req, _res, next) => (env.EVAL_ENABLED ? next() : next(Errors.notFound("Route"))));

evalRouter.post("/actors", async (req: Request, res: Response) => {
  const input = CreateActorsBody.parse(req.body);
  res.status(201).json(await createActors(input));
});

registry.registerPath({
  method: "post",
  path: "/api/eval/actors",
  tags: ["Eval (test hooks)"],
  summary: "Create test riders, restaurants and customers near a point (only when EVAL_ENABLED=true)",
  request: {
    body: {
      content: {
        "application/json": {
          schema: CreateActorsBody,
          example: { riders: 5, restaurants: 2, customers: 3, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 },
        },
      },
    },
  },
  responses: { 201: { description: "Actors with tokens", content: { "application/json": { schema: ActorsResponse } } }, ...errorResponses(400, 404) },
});
