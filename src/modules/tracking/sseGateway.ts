import type { Response } from "express";
import type { Redis } from "ioredis";
import { createRedis } from "../../lib/redis.js";
import { logger } from "../../utils/logger.js";
import { channel } from "./trackingStore.js";

/**
 * Server-Sent Events gateway.
 * ONE Redis subscriber connection per server process, fanned out to all browser connections in memory.
 * We SUBSCRIBE to an order's channel when its first viewer connects and UNSUBSCRIBE when the last leaves.
 * Because events go through Redis pub/sub, a status change made on any server instance reaches viewers on every instance.
 */
const MAX_CONNECTIONS = 5000;
const MAX_PER_ORDER = 20;
const HEARTBEAT_MS = 15_000;

let sub: Redis | null = null;
const viewers = new Map<string, Set<Response>>();
let total = 0;
let seq = 0;
let heartbeat: NodeJS.Timeout | null = null;

function subscriber(): Redis {
  if (sub) return sub;
  sub = createRedis("sse-sub");
  sub.on("message", (ch: string, message: string) => {
    const orderId = ch.slice("track:".length);
    const set = viewers.get(orderId);
    if (!set) return;
    let parsed: { event: string; data: Record<string, unknown> };
    try {
      parsed = JSON.parse(message);
    } catch {
      return;
    }
    for (const res of set) send(res, parsed.event, parsed.data);
    const status = parsed.data.status as string | undefined;
    if (status === "DELIVERED" || status === "CANCELLED") {
      for (const res of [...set]) {
        send(res, "end", { order_id: orderId, status });
        res.end();
      }
    }
  });
  heartbeat = setInterval(() => {
    // A comment line keeps proxies (Render/Cloudflare) from closing an idle stream.
    for (const set of viewers.values()) for (const res of set) res.write(`: ping ${Date.now()}\n\n`);
  }, HEARTBEAT_MS);
  heartbeat.unref();
  return sub;
}

export function send(res: Response, event: string, data: unknown) {
  res.write(`id: ${++seq}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export function canAccept(orderId: string): { ok: true } | { ok: false; reason: string } {
  if (total >= MAX_CONNECTIONS) return { ok: false, reason: "server is at its live-tracking connection limit" };
  if ((viewers.get(orderId)?.size ?? 0) >= MAX_PER_ORDER) return { ok: false, reason: "too many open tracking streams for this order" };
  return { ok: true };
}

/** Starts the SSE response and registers it. Returns a cleanup function. */
export async function open(orderId: string, res: Response): Promise<() => void> {
  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no"); // stop proxy buffering
  res.flushHeaders();
  res.write("retry: 3000\n\n"); // browsers reconnect after 3 s if the connection drops

  let set = viewers.get(orderId);
  if (!set) {
    set = new Set();
    viewers.set(orderId, set);
    await subscriber().subscribe(channel(orderId));
  }
  set.add(res);
  total++;

  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    total--;
    const s = viewers.get(orderId);
    s?.delete(res);
    if (s && s.size === 0) {
      viewers.delete(orderId);
      sub?.unsubscribe(channel(orderId)).catch((err) => logger.warn({ err: err.message }, "unsubscribe failed"));
    }
  };
}

export const stats = () => ({ connections: total, orders: viewers.size });

export async function closeGateway() {
  if (heartbeat) clearInterval(heartbeat);
  for (const set of viewers.values()) for (const res of set) res.end();
  viewers.clear();
  total = 0;
  sub?.disconnect();
  sub = null;
}
