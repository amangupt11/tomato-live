import "dotenv/config";
import { z } from "zod";

// All configuration is read and checked once, at startup.
// If something required is missing, the app refuses to start with a clear message.
const bool = z
  .string()
  .optional()
  .transform((v) => v === "true" || v === "1");

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  DB_POOL_MAX: z.coerce.number().int().positive().default(10),
  REDIS_URL: z.string().min(1, "REDIS_URL is required"),
  JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
  JWT_EXPIRES_IN: z.string().default("24h"),

  // Test hook POST /api/eval/actors (off unless explicitly enabled)
  EVAL_ENABLED: bool,
  EVAL_TOKEN_EXPIRES_IN: z.string().default("7d"),
  EVAL_SPREAD_KM: z.coerce.number().positive().default(2),

  // Demo logins for the README (seeded on startup when SEED_DEMO=true)
  SEED_DEMO: bool,
  DEMO_PASSWORD: z.string().min(8).default("Tomato@12345"),

  // Rate limiting (bonus). Limits are per user (or per IP when not logged in), per minute.
  RATE_LIMIT_ENABLED: z
    .string()
    .optional()
    .transform((v) => v !== "false"),
  RATE_LIMIT_DEFAULT_PER_MIN: z.coerce.number().int().positive().default(600),
  RATE_LIMIT_LOCATION_PER_MIN: z.coerce.number().int().positive().default(60),
  RATE_LIMIT_LOGIN_PER_MIN: z.coerce.number().int().positive().default(20),
  RATE_LIMIT_SUPPORT_PER_MIN: z.coerce.number().int().positive().default(20),

  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const problems = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n");
  // eslint-disable-next-line no-console
  console.error(`Invalid environment configuration:\n${problems}`);
  process.exit(1);
}

export const env = parsed.data;
export type Env = typeof env;
