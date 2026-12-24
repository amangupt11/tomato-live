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
  RATE_LIMIT_DEFAULT_PER_MIN: z.coerce.number().int().positive().default(1200),
  RATE_LIMIT_LOCATION_PER_MIN: z.coerce.number().int().positive().default(300), // one ping per 200 ms; normal apps send 12/min
  RATE_LIMIT_LOGIN_PER_MIN: z.coerce.number().int().positive().default(20),
  RATE_LIMIT_SUPPORT_PER_MIN: z.coerce.number().int().positive().default(20),

  // Dispatch (all have production defaults; tests shorten the timers)
  DISPATCH_RADIUS_KM: z.coerce.number().positive().default(5),
  DISPATCH_MAX_RADIUS_KM: z.coerce.number().positive().default(10),
  OFFER_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  DISPATCH_RETRY_MS: z.coerce.number().int().positive().default(10_000),
  // A rider who rejected or let an offer expire is not offered the same order again for this long
  DISPATCH_REOFFER_COOLDOWN_MS: z.coerce.number().int().nonnegative().default(120_000),
  DISPATCH_WORKER_CONCURRENCY: z.coerce.number().int().positive().default(10),
  // When nobody is free, retries slow down 10 s -> 20 s -> 40 s -> 60 s (max), and stop after 2 hours (DISPATCH_STALLED).
  // This stops abandoned orders from keeping the database awake all day (free-tier compute budget).
  DISPATCH_RETRY_MAX_MS: z.coerce.number().int().positive().default(60_000),
  DISPATCH_GIVE_UP_MS: z.coerce.number().int().positive().default(2 * 3600 * 1000),
  // Batching: prefer a rider already going to the same restaurant (pickup within 0.5 km) with a drop within 2 km,
  // as long as they are at most 2 km further away than the nearest free rider.
  BATCH_PICKUP_KM: z.coerce.number().positive().default(0.5),
  BATCH_DROP_KM: z.coerce.number().positive().default(2),
  BATCH_MAX_EXTRA_KM: z.coerce.number().nonnegative().default(2),
  // Surge: more waiting orders than free riders nearby (and at least SURGE_MIN_DEMAND waiting).
  SURGE_MIN_DEMAND: z.coerce.number().int().positive().default(3),
  SURGE_MAX_EXTRA_MINUTES: z.coerce.number().nonnegative().default(20),
  RIDER_OFFLINE_AFTER_MS: z.coerce.number().int().positive().default(60_000),
  // Turn background jobs off for a pure API process (e.g. some tests). Default on: one deployable.
  WORKERS_ENABLED: z
    .string()
    .optional()
    .transform((v) => v !== "false"),

  // Payment webhook (set WEBHOOK_SECRET=whsec_aiopen_r2_test on the deployment for the judges' tests)
  WEBHOOK_SECRET: z.string().min(8).optional(),
  WEBHOOK_TOLERANCE_S: z.coerce.number().int().positive().default(300),

  // ETA / promised time
  ETA_DEFAULT_SPEED_KMH: z.coerce.number().positive().default(20),
  ETA_ROAD_FACTOR: z.coerce.number().min(1).default(1.3),
  PREP_MINUTES: z.coerce.number().nonnegative().default(15),
  PROMISE_BUFFER_MINUTES: z.coerce.number().nonnegative().default(5),

  // AI support (Gemini). Without a key, answers come from the rule-based engine using the same real data.
  GEMINI_API_KEY: z.string().min(10).optional(),
  // A stable model id from Google's model list. If Google says it is not found, the app discovers a working one.
  GEMINI_MODEL: z.string().default("gemini-3.5-flash-lite"),
  GEMINI_API_VERSION: z.string().default("v1beta"),
  GEMINI_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),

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
