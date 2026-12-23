import { createApp } from "./app.js";
import { env } from "./config/env.js";
import { migrate } from "./db/migrate.js";
import { pool } from "./db/pool.js";
import { seedDemo } from "./db/seed.js";
import { redis } from "./lib/redis.js";
import { startBackgroundJobs, stopBackgroundJobs } from "./modules/dispatch/background.js";
import { startDispatchWorker, stopDispatchWorker } from "./modules/dispatch/dispatch.worker.js";
import { logger } from "./utils/logger.js";

async function main() {
  await migrate();
  if (env.SEED_DEMO) await seedDemo();

  const app = createApp();
  if (env.WORKERS_ENABLED) {
    // One deployable: the dispatch worker and background jobs run in this process, but never inside a request.
    startDispatchWorker();
    startBackgroundJobs();
  }
  const server = app.listen(env.PORT, () => logger.info({ port: env.PORT }, "Tomato Live API listening"));

  // Graceful shutdown: stop accepting requests, finish in-flight ones, then close connections.
  const shutdown = async (signal: string) => {
    logger.info({ signal }, "shutting down");
    server.close();
    await Promise.allSettled([stopDispatchWorker(), stopBackgroundJobs()]);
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
