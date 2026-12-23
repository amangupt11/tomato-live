import type { AuthUser, Role } from "../auth/auth.types.js";
import { AppError } from "../../utils/errors.js";

export const ORDER_STATUSES = ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

/** Who may act on an order. "owner" checks are done against the order row (restaurant/customer/rider ids). */
type Actor = "customer" | "restaurant" | "rider" | "admin";

interface Rule {
  by: Actor[];
  requiresPayment?: boolean;
  requiresRider?: boolean;
}

/**
 * The ONLY legal transitions. Anything not listed here is rejected with 409 INVALID_TRANSITION.
 *
 *   PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED
 *      \________\___________\
 *                  -> CANCELLED (rules below)
 *
 * Cancellation rules:
 *  - customer:   only while PLACED (before the restaurant accepts)
 *  - restaurant: while PLACED or ACCEPTED (e.g. item out of stock)
 *  - admin:      any time before pickup (PLACED, ACCEPTED, READY)
 *  - nobody can cancel after PICKED_UP; DELIVERED and CANCELLED are final.
 */
export const TRANSITIONS: Record<OrderStatus, Partial<Record<OrderStatus, Rule>>> = {
  PLACED: {
    ACCEPTED: { by: ["restaurant", "admin"], requiresPayment: true },
    CANCELLED: { by: ["customer", "restaurant", "admin"] },
  },
  ACCEPTED: {
    READY: { by: ["restaurant", "admin"] },
    CANCELLED: { by: ["restaurant", "admin"] },
  },
  READY: {
    PICKED_UP: { by: ["rider", "admin"], requiresRider: true },
    CANCELLED: { by: ["admin"] },
  },
  PICKED_UP: {
    DELIVERED: { by: ["rider", "admin"], requiresRider: true },
  },
  DELIVERED: {},
  CANCELLED: {},
};

export interface OrderForCheck {
  status: OrderStatus;
  payment_status: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
}

/** Is this user one of the people allowed to see/act on this order, in their role? */
export function isParticipant(order: OrderForCheck, user: AuthUser): boolean {
  switch (user.role as Role) {
    case "admin":
      return true;
    case "customer":
      return order.customer_id === user.id;
    case "restaurant":
      return order.restaurant_id === user.id;
    case "rider":
      return order.rider_id === user.id;
    default:
      return false;
  }
}

/**
 * Pure check, no database. Throws an AppError explaining exactly why a move is not allowed.
 * Order of checks: legal path -> right role -> owns the order -> business preconditions.
 */
export function assertTransition(order: OrderForCheck, to: OrderStatus, user: AuthUser): void {
  const rule = TRANSITIONS[order.status][to];
  if (!rule) {
    const allowed = Object.keys(TRANSITIONS[order.status]);
    throw new AppError(409, "INVALID_TRANSITION", `Cannot move order from ${order.status} to ${to}`, {
      from: order.status,
      to,
      allowed_next: allowed,
    });
  }
  if (!rule.by.includes(user.role as Actor)) {
    throw new AppError(403, "FORBIDDEN", `A ${user.role} cannot move an order from ${order.status} to ${to}`, {
      allowed_roles: rule.by,
    });
  }
  if (user.role !== "admin" && !isParticipant(order, user)) {
    throw new AppError(403, "FORBIDDEN", "This order does not belong to you");
  }
  if (rule.requiresPayment && order.payment_status !== "PAID") {
    throw new AppError(409, "PAYMENT_PENDING", "The order can be accepted only after payment succeeds");
  }
  if (rule.requiresRider && !order.rider_id) {
    throw new AppError(409, "RIDER_NOT_ASSIGNED", "No rider is assigned to this order yet");
  }
}

/** Which timestamp column to set when entering a status. */
export const STATUS_TIMESTAMP: Record<OrderStatus, string | null> = {
  PLACED: null,
  ACCEPTED: "accepted_at",
  READY: "ready_at",
  PICKED_UP: "picked_up_at",
  DELIVERED: "delivered_at",
  CANCELLED: "cancelled_at",
};
