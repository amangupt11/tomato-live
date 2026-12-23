import jwt, { type SignOptions } from "jsonwebtoken";
import { env } from "../../config/env.js";
import { ROLES, type AuthUser, type Role } from "./auth.types.js";

const ALGORITHM = "HS256";

export function signToken(user: AuthUser, expiresIn: string = env.JWT_EXPIRES_IN): string {
  return jwt.sign({ role: user.role }, env.JWT_SECRET, {
    algorithm: ALGORITHM,
    subject: user.id,
    expiresIn: expiresIn as SignOptions["expiresIn"],
  });
}

/** Returns the user inside a valid token, or null if the token is invalid/expired. */
export function verifyToken(token: string): AuthUser | null {
  try {
    // Pin the algorithm so a token signed with "none" or another algorithm is rejected.
    const payload = jwt.verify(token, env.JWT_SECRET, { algorithms: [ALGORITHM] });
    if (typeof payload === "string" || !payload.sub) return null;
    const role = (payload as { role?: unknown }).role;
    if (typeof role !== "string" || !(ROLES as readonly string[]).includes(role)) return null;
    return { id: payload.sub, role: role as Role };
  } catch {
    return null;
  }
}
