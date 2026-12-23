import express from "express";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { redis } from "../src/lib/redis.js";
import { errorHandler } from "../src/middleware/errorHandler.js";
import { rateLimit } from "../src/middleware/rateLimit.js";
import { requestId } from "../src/middleware/requestId.js";

afterAll(() => redis.disconnect());

describe("rate limiter", () => {
  it("allows up to the limit per user, then 429 with Retry-After", async () => {
    const app = express();
    app.use(requestId);
    app.use((req, _res, next) => {
      req.user = { id: String(req.headers["x-user"]), role: "customer" };
      next();
    });
    app.get("/x", rateLimit(`t${Date.now()}`, 3), (_req, res) => res.json({ ok: true }));
    app.use(errorHandler);

    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await request(app).get("/x").set("x-user", "alice")).status);
    expect(codes).toEqual([200, 200, 200, 429, 429]);

    const blocked = await request(app).get("/x").set("x-user", "alice");
    expect(blocked.body.error.code).toBe("RATE_LIMITED");
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);

    // a different user on the same IP is not affected
    expect((await request(app).get("/x").set("x-user", "bob")).status).toBe(200);
  });
});
