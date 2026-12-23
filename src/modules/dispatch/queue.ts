import { Queue } from "bullmq";
import { env } from "../../config/env.js";
import { createRedis } from "../../lib/redis.js";
import { logger } from "../../utils/logger.js";

/**
 * One BullMQ queue, two job types:
 *   "dispatch"       { orderId }  -> find the nearest free rider and create an offer
 *   "offer-timeout"  { offerId }  -> runs 30 s after an offer; if still PENDING, expire it and dispatch again
 * Jobs are removed when done so the small free Redis (25 MB) never fills up.
 */
export const QUEUE_NAME = "dispatch";

export type DispatchJob = { orderId: string; reason: string };
export type OfferTimeoutJob = { offerId: string };

let queue: Queue | null = null;

export function getQueue(): Queue {
  queue ??= new Queue(QUEUE_NAME, {
    connection: createRedis("queue"),
    defaultJobOptions: {
      removeOnComplete: true,
      removeOnFail: { count: 200 },
      attempts: 5,
      backoff: { type: "exponential", delay: 1000 },
    },
  });
  return queue;
}

export async function enqueueDispatch(orderId: string, reason: string, delayMs = 0): Promise<void> {
  try {
    await getQueue().add("dispatch", { orderId, reason } satisfies DispatchJob, { delay: delayMs });
  } catch (err) {
    // Not fatal: the reconciler will find READY orders without a rider and re-queue them.
    logger.error({ err, orderId }, "failed to enqueue dispatch");
  }
}

export async function scheduleOfferTimeout(offerId: string): Promise<void> {
  try {
    // jobId makes this idempotent: scheduling the same offer twice creates one timer.
    // Small grace (+250 ms) so the timer never fires before the database considers the offer expired.
    await getQueue().add("offer-timeout", { offerId } satisfies OfferTimeoutJob, {
      delay: env.OFFER_TIMEOUT_MS + 250,
      jobId: `offer-timeout-${offerId}`,
    });
  } catch (err) {
    logger.error({ err, offerId }, "failed to schedule offer timeout");
  }
}

export async function closeQueue(): Promise<void> {
  await queue?.close();
  queue = null;
}
