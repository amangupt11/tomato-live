import type { NextFunction, Request, Response } from "express";
import { env } from "../config/env.js";
import { redis } from "../lib/redis.js";
import { AppError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";

/**
 * Fixed-window rate limiter in Redis (bonus feature).
 * Key = policy + who (user id if logged in, else IP) + current minute.
 * Limits are per USER, not per IP, on purpose: a load test or simulator sends all traffic from one IP,
 * and we must not block 100 honest riders just because they share an address.
 * If Redis is down we "fail open" (allow the request) so a cache problem never takes the API down.
 */
export function rateLimit(policy: string, limitPerMin: number) {
  return async (req: Request, res: Response, next: NextFunction) => {
    if (!env.RATE_LIMIT_ENABLED) return next();
    const who = req.user ? `u:${req.user.id}` : `ip:${req.ip}`;
    const windowStart = Math.floor(Date.now() / 60_000);
    const key = `rl:${policy}:${who}:${windowStart}`;
    try {
      const results = await redis.multi().incr(key).pexpire(key, 61_000).exec();
      const count = Number(results?.[0]?.[1] ?? 0);
      const resetSec = 60 - Math.floor((Date.now() / 1000) % 60);
      res.setHeader("X-RateLimit-Limit", String(limitPerMin));
      res.setHeader("X-RateLimit-Remaining", String(Math.max(0, limitPerMin - count)));
      if (count > limitPerMin) {
        res.setHeader("Retry-After", String(resetSec));
        return next(new AppError(429, "RATE_LIMITED", `Too many requests. Try again in ${resetSec} seconds.`));
      }
    } catch (err) {
      logger.warn({ err: (err as Error).message }, "rate limiter unavailable, allowing request");
    }
    next();
  };
}
