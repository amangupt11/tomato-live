import type { Request, Response } from "express";
import { z } from "zod";
import { Errors } from "../../utils/errors.js";
import { CreateOrderBody, IdempotencyKeyHeader, OrderIdParams, StatusBody } from "./orders.schemas.js";
import { ordersService } from "./orders.service.js";

export const ordersController = {
  async create(req: Request, res: Response) {
    const rawKey = req.header("Idempotency-Key");
    if (!rawKey) throw Errors.badRequest("Idempotency-Key header is required");
    const key = IdempotencyKeyHeader.parse(rawKey);
    const input = CreateOrderBody.parse(req.body);
    const { status, body, replayed } = await ordersService.create(req.user!, input, key);
    if (replayed) res.setHeader("Idempotent-Replayed", "true");
    res.status(status).json(body);
  },

  async get(req: Request, res: Response) {
    const { id } = OrderIdParams.parse(req.params);
    res.json(await ordersService.get(req.user!, id));
  },

  async list(req: Request, res: Response) {
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }).parse(req.query);
    res.json({ orders: await ordersService.list(req.user!, limit) });
  },

  async changeStatus(req: Request, res: Response) {
    const { id } = OrderIdParams.parse(req.params);
    const { status, reason } = StatusBody.parse(req.body);
    res.json(await ordersService.changeStatus(req.user!, id, status, reason));
  },
};
