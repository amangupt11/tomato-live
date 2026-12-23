import { pino } from "pino";
import { env } from "../config/env.js";

export const logger = pino({
  level: env.NODE_ENV === "test" ? "silent" : env.LOG_LEVEL,
  // Never log secrets or tokens.
  redact: ["req.headers.authorization", "req.headers['x-signature']", "req.query.token"],
});
