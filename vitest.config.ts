import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    globalSetup: ["tests/globalSetup.ts"],
    fileParallelism: false, // test files share one database
    testTimeout: 30_000,
    env: {
      NODE_ENV: "test",
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? "postgres://postgres@localhost:5432/tomato_test?host=/tmp",
      REDIS_URL: process.env.TEST_REDIS_URL ?? "redis://localhost:6379/1",
      JWT_SECRET: "test-secret-test-secret-test-secret-123",
      EVAL_ENABLED: "true",
      DB_POOL_MAX: "30",
      // Short timers so tests run in seconds (production: 30 s offers, 10 s retries)
      OFFER_TIMEOUT_MS: "1500",
      DISPATCH_RETRY_MS: "300",
      DISPATCH_WORKER_CONCURRENCY: "10",
      RATE_LIMIT_DEFAULT_PER_MIN: "1000000",
      RATE_LIMIT_LOCATION_PER_MIN: "1000000",
      RATE_LIMIT_SUPPORT_PER_MIN: "1000000",
      WEBHOOK_SECRET: "whsec_aiopen_r2_test",
    },
  },
});
