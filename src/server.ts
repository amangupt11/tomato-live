import { createApp } from "./app.js";
import { env } from "./config/env.js";
import { migrate } from "./db/migrate.js";
import { pool } from "./db/pool.js";
import { seedDemo } from "./db/seed.js";
import { redis } from "./lib/redis.js";
import { logger } from "./utils/logger.js";

async function main() {
  await migrate();
  if (env.SEED_DEMO) await seedDemo();

  const app = createApp();
  const server = app.listen(env.PORT, () => logger.info({ port: env.PORT }, "Tomato Live API listening"));

  // Graceful shutdown: stop accepting requests, finish in-flight ones, then close connections.
  const shutdown = async (signal: string) => {
    logger.info({ signal }, "shutting down");
    server.close();
    await Promise.allSettled([pool.end(), redis.quit()]);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  logger.fatal({ err }, "failed to start");
  process.exit(1);
});
