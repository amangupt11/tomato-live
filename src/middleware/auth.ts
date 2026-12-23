import type { NextFunction, Request, Response } from "express";
import { verifyToken } from "../modules/auth/jwt.js";
import type { Role } from "../modules/auth/auth.types.js";
import { Errors } from "../utils/errors.js";

/**
 * Reads "Authorization: Bearer <jwt>".
 * `allowQueryToken` is only for SSE: browsers' EventSource cannot send headers, so the
 * tracking stream also accepts ?token=<jwt>. Normal endpoints do not accept tokens in the URL.
 */
export function authenticate(options: { allowQueryToken?: boolean } = {}) {
  return (req: Request, _res: Response, next: NextFunction) => {
    let token: string | undefined;
    const header = req.headers.authorization;
    if (header?.startsWith("Bearer ")) token = header.slice(7).trim();
    if (!token && options.allowQueryToken && typeof req.query.token === "string") token = req.query.token;
    if (!token) return next(Errors.unauthorized());
    const user = verifyToken(token);
    if (!user) return next(Errors.unauthorized("Invalid or expired token"));
    req.user = user;
    next();
  };
}

export function requireRole(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) return next(Errors.unauthorized());
    if (!roles.includes(req.user.role)) {
      return next(Errors.forbidden(`This action needs one of these roles: ${roles.join(", ")}`));
    }
    next();
  };
}
