import { EventEmitter } from "node:events";
import type { OrderRow } from "../modules/orders/orders.repository.js";
import { logger } from "../utils/logger.js";

/**
 * In-process events, emitted only AFTER a database transaction commits.
 * Modules listen here instead of calling each other directly:
 *   orders   -> "order.status_changed" -> dispatch (enqueue on READY), tracking (push to customer)
 *   dispatch -> "offer.created", "order.assigned" -> tracking
 * Listeners must be fast and must not throw; heavy work goes to the BullMQ queue.
 */
export interface DomainEvents {
  "order.status_changed": { order: OrderRow; from: string | null; to: string; actorRole: string | null };
  "offer.created": { offerId: string; orderId: string; riderId: string; expiresAt: Date; distanceKm: number };
  "order.assigned": { order: OrderRow; riderId: string; offerId: string };
  "order.payment_succeeded": { order: OrderRow };
}

class TypedBus {
  private emitter = new EventEmitter();
  constructor() {
    this.emitter.setMaxListeners(50);
  }
  on<K extends keyof DomainEvents>(event: K, fn: (payload: DomainEvents[K]) => void | Promise<void>) {
    this.emitter.on(event, (payload) => {
      Promise.resolve()
        .then(() => fn(payload))
        .catch((err) => logger.error({ err, event }, "domain event listener failed"));
    });
  }
  emit<K extends keyof DomainEvents>(event: K, payload: DomainEvents[K]) {
    this.emitter.emit(event, payload);
  }
}

export const domainEvents = new TypedBus();
