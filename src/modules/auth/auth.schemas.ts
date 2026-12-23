import { z } from "../../docs/zod.js";

export const LoginBody = z
  .object({
    email: z.email().max(200),
    password: z.string().min(1).max(200),
  })
  .openapi("LoginBody");

export const RegisterBody = z
  .object({
    name: z.string().trim().min(1).max(100),
    email: z.email().max(200),
    password: z.string().min(8).max(200),
    lat: z.number().min(-90).max(90).optional(),
    lng: z.number().min(-180).max(180).optional(),
  })
  .openapi("RegisterBody");

export const AuthResponse = z
  .object({
    token: z.string(),
    user: z.object({ id: z.uuid(), role: z.enum(["customer", "restaurant", "rider", "admin"]), name: z.string() }),
  })
  .openapi("AuthResponse");
