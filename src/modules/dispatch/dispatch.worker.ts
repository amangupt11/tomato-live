import { Worker, type Job } from "bullmq";
import { env } from "../../config/env.js";
import { createRedis } from "../../lib/redis.js";
import { logger } from "../../utils/logger.js";
import { dispatchOrder, expireOffer } from "./dispatch.service.js";
import { QUEUE_NAME, type DispatchJob, type OfferTimeoutJob } from "./queue.js";

let worker: Worker | null = null;

async function process(job: Job) {
  if (job.name === "dispatch") {
    const { orderId, reason, noRider } = job.data as DispatchJob;
    const res = await dispatchOrder(orderId, noRider ?? 0);
    logger.debug({ orderId, reason, ...res }, "dispatch job done");
    return res;
  }
  if (job.name === "offer-timeout") {
    const { offerId } = job.data as OfferTimeoutJob;
    return { result: await expireOffer(offerId) };
  }
  logger.warn({ name: job.name }, "unknown job");
  return null;
}

/** The async dispatch worker. Runs in the same process as the API (one deployable), separate from HTTP requests. */
export function startDispatchWorker(): Worker {
  worker ??= new Worker(QUEUE_NAME, process, {
    connection: createRedis("worker"),
    concurrency: env.DISPATCH_WORKER_CONCURRENCY,
  });
  worker.on("failed", (job, err) => logger.error({ err: err.message, job: job?.name, data: job?.data }, "job failed"));
  return worker;
}

export async function stopDispatchWorker(): Promise<void> {
  await worker?.close();
  worker = null;
}
