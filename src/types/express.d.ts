import type { AuthUser } from "../modules/auth/auth.types.js";

declare global {
  namespace Express {
    interface Request {
      /** Set by the authenticate middleware. */
      user?: AuthUser;
      /** Set by the requestId middleware; also returned in the X-Request-Id header and in error bodies. */
      requestId: string;
      /** Exact bytes of the request body. Needed to verify the payment webhook signature. */
      rawBody?: Buffer;
    }
  }
}

export {};
