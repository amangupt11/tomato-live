import { Router } from "express";
import { env } from "../../config/env.js";
import { authenticate } from "../../middleware/auth.js";
import { rateLimit } from "../../middleware/rateLimit.js";
import { errorResponses, registry, z } from "../../docs/zod.js";
import { authController } from "./auth.controller.js";
import { AuthResponse, LoginBody, RegisterBody } from "./auth.schemas.js";

export const authRouter = Router();

// Login is limited per IP to slow down password guessing.
authRouter.post("/login", rateLimit("login", env.RATE_LIMIT_LOGIN_PER_MIN), authController.login);
authRouter.post("/register", rateLimit("login", env.RATE_LIMIT_LOGIN_PER_MIN), authController.register);
authRouter.get("/me", authenticate(), authController.me);

registry.registerPath({
  method: "post",
  path: "/api/auth/login",
  tags: ["Auth"],
  summary: "Log in with email and password; returns a JWT",
  request: { body: { content: { "application/json": { schema: LoginBody } } } },
  responses: { 200: { description: "Logged in", content: { "application/json": { schema: AuthResponse } } }, ...errorResponses(400, 401, 429) },
});
registry.registerPath({
  method: "post",
  path: "/api/auth/register",
  tags: ["Auth"],
  summary: "Sign up as a customer",
  request: { body: { content: { "application/json": { schema: RegisterBody } } } },
  responses: { 201: { description: "Created", content: { "application/json": { schema: AuthResponse } } }, ...errorResponses(400, 409, 429) },
});
registry.registerPath({
  method: "get",
  path: "/api/auth/me",
  tags: ["Auth"],
  summary: "Who am I",
  security: [{ bearerAuth: [] }],
  responses: {
    200: { description: "Current user", content: { "application/json": { schema: z.object({ id: z.string(), role: z.string(), name: z.string(), email: z.string().nullable() }) } } },
    ...errorResponses(401),
  },
});
