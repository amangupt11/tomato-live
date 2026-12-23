import type { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";
import { AppError } from "../utils/errors.js";
import { logger } from "../utils/logger.js";

interface ErrorBody {
  error: { code: string; message: string; details?: unknown; request_id?: string };
}

function body(req: Request, code: string, message: string, details?: unknown): ErrorBody {
  return { error: { code, message, ...(details !== undefined ? { details } : {}), request_id: req.requestId } };
}

/** 404 for unknown routes, in the same error format. */
export function notFoundHandler(req: Request, res: Response) {
  res.status(404).json(body(req, "NOT_FOUND", `Route ${req.method} ${req.path} not found`));
}

/** The single place where errors become HTTP responses. */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  if (err instanceof AppError) {
    if (err.status >= 500) logger.error({ err, requestId: req.requestId }, err.message);
    return res.status(err.status).json(body(req, err.code, err.message, err.details));
  }
  if (err instanceof ZodError) {
    const details = err.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
    return res.status(400).json(body(req, "VALIDATION_ERROR", "Request validation failed", details));
  }
  // Errors raised by express.json() for broken or oversized bodies
  const e = err as { type?: string; status?: number };
  if (e?.type === "entity.parse.failed") {
    return res.status(400).json(body(req, "INVALID_JSON", "Request body is not valid JSON"));
  }
  if (e?.type === "entity.too.large") {
    return res.status(413).json(body(req, "PAYLOAD_TOO_LARGE", "Request body is too large"));
  }
  logger.error({ err, requestId: req.requestId }, "Unhandled error");
  return res.status(500).json(body(req, "INTERNAL_ERROR", "Something went wrong"));
}
