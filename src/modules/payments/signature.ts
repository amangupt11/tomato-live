import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Verifies   X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
 *
 * - The HMAC is computed over the RAW bytes we received, never over re-serialised JSON
 *   (re-serialising can change spacing/key order and break the signature).
 * - Comparison is constant-time (timingSafeEqual) so an attacker cannot guess the signature byte by byte.
 * - The timestamp is inside the signed text, so it cannot be changed without breaking the signature.
 *   Rejecting old timestamps therefore stops replay of a captured, genuinely-signed request.
 */
export type SignatureCheck =
  | { ok: true; timestamp: number }
  | { ok: false; reason: "missing" | "malformed" | "mismatch" | "expired"; timestamp?: number };

export function sign(secret: string, timestamp: number, rawBody: string | Buffer): string {
  return createHmac("sha256", secret).update(`${timestamp}.`).update(rawBody).digest("hex");
}

export function verifySignature(
  header: string | undefined,
  rawBody: Buffer,
  secret: string,
  toleranceS: number,
  nowS = Math.floor(Date.now() / 1000),
): SignatureCheck {
  if (!header) return { ok: false, reason: "missing" };
  let t: number | undefined;
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === "t" && /^\d{1,12}$/.test(v)) t = Number(v);
    if (k === "v1" && /^[0-9a-f]{64}$/i.test(v)) v1.push(v.toLowerCase());
  }
  if (t === undefined || v1.length === 0) return { ok: false, reason: "malformed" };

  const expected = Buffer.from(sign(secret, t, rawBody), "hex");
  const match = v1.some((candidate) => timingSafeEqual(Buffer.from(candidate, "hex"), expected));
  if (!match) return { ok: false, reason: "mismatch", timestamp: t };
  if (Math.abs(nowS - t) > toleranceS) return { ok: false, reason: "expired", timestamp: t };
  return { ok: true, timestamp: t };
}
