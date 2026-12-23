import { Redis, type RedisOptions } from "ioredis";
import { env } from "../config/env.js";
import { logger } from "../utils/logger.js";

// maxRetriesPerRequest: null is required by BullMQ for blocking connections;
// we use the same option everywhere so a short Redis blip does not crash requests.
const baseOptions: RedisOptions = { maxRetriesPerRequest: null, enableReadyCheck: true };

export function createRedis(name: string): Redis {
  const client = new Redis(env.REDIS_URL, { ...baseOptions, connectionName: `tomato:${name}` });
  client.on("error", (err) => logger.error({ err: err.message, name }, "Redis error"));
  return client;
}

/** Shared client for normal commands (GEO, rate limits, pub). */
export const redis = createRedis("main");
