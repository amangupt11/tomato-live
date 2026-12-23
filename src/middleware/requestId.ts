import { randomUUID } from "node:crypto";
import type { NextFunction, Request, Response } from "express";

/** Every request gets an id (or keeps the caller's X-Request-Id) so logs and errors can be matched. */
export function requestId(req: Request, res: Response, next: NextFunction) {
  const incoming = req.headers["x-request-id"];
  req.requestId = typeof incoming === "string" && /^[\w-]{1,100}$/.test(incoming) ? incoming : randomUUID();
  res.setHeader("X-Request-Id", req.requestId);
  next();
}
