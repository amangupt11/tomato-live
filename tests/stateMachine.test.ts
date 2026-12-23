import { describe, expect, it } from "vitest";
import { assertTransition, ORDER_STATUSES, TRANSITIONS, type OrderForCheck } from "../src/modules/orders/stateMachine.js";
import { AppError } from "../src/utils/errors.js";

const base: OrderForCheck = { status: "PLACED", payment_status: "PAID", customer_id: "c1", restaurant_id: "r1", rider_id: "d1" };
const restaurant = { id: "r1", role: "restaurant" as const };
const customer = { id: "c1", role: "customer" as const };
const rider = { id: "d1", role: "rider" as const };
const admin = { id: "a1", role: "admin" as const };

function code(fn: () => void): string | null {
  try {
    fn();
    return null;
  } catch (e) {
    return e instanceof AppError ? e.code : "OTHER";
  }
}

describe("order state machine", () => {
  it("allows the happy path with the right actors", () => {
    expect(code(() => assertTransition({ ...base, status: "PLACED" }, "ACCEPTED", restaurant))).toBeNull();
    expect(code(() => assertTransition({ ...base, status: "ACCEPTED" }, "READY", restaurant))).toBeNull();
    expect(code(() => assertTransition({ ...base, status: "READY" }, "PICKED_UP", rider))).toBeNull();
    expect(code(() => assertTransition({ ...base, status: "PICKED_UP" }, "DELIVERED", rider))).toBeNull();
  });

  it("rejects every transition that is not in the table", () => {
    for (const from of ORDER_STATUSES) {
      for (const to of ORDER_STATUSES) {
        if (TRANSITIONS[from][to]) continue;
        expect(code(() => assertTransition({ ...base, status: from }, to, admin))).toBe("INVALID_TRANSITION");
      }
    }
  });

  it("blocks accept before payment", () => {
    expect(code(() => assertTransition({ ...base, payment_status: "PENDING" }, "ACCEPTED", restaurant))).toBe("PAYMENT_PENDING");
  });

  it("checks role and ownership", () => {
    expect(code(() => assertTransition(base, "ACCEPTED", customer))).toBe("FORBIDDEN");
    expect(code(() => assertTransition(base, "ACCEPTED", { id: "other", role: "restaurant" }))).toBe("FORBIDDEN");
    expect(code(() => assertTransition({ ...base, status: "READY" }, "PICKED_UP", { id: "other", role: "rider" }))).toBe("FORBIDDEN");
  });

  it("needs an assigned rider for pickup", () => {
    expect(code(() => assertTransition({ ...base, status: "READY", rider_id: null }, "PICKED_UP", admin))).toBe("RIDER_NOT_ASSIGNED");
  });

  it("applies cancellation rules", () => {
    expect(code(() => assertTransition({ ...base, status: "PLACED" }, "CANCELLED", customer))).toBeNull();
    expect(code(() => assertTransition({ ...base, status: "ACCEPTED" }, "CANCELLED", customer))).toBe("FORBIDDEN");
    expect(code(() => assertTransition({ ...base, status: "ACCEPTED" }, "CANCELLED", restaurant))).toBeNull();
    expect(code(() => assertTransition({ ...base, status: "READY" }, "CANCELLED", restaurant))).toBe("FORBIDDEN");
    expect(code(() => assertTransition({ ...base, status: "READY" }, "CANCELLED", admin))).toBeNull();
    expect(code(() => assertTransition({ ...base, status: "PICKED_UP" }, "CANCELLED", admin))).toBe("INVALID_TRANSITION");
  });
});
