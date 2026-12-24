import { env } from "../../config/env.js";
import type { OrderEventRow, OrderRow } from "../orders/orders.repository.js";
import { roadKm } from "../tracking/eta.js";

/**
 * Rule-based delay classifier for ops (deterministic, explainable, uses only real data).
 * The delivery is split into phases; each has an expected duration. The phase that ran over
 * its expectation the most is the delay reason. The phase in progress is measured up to "now".
 */
export const REASONS = {
  ON_TRACK: "No delay: every step is within its expected time",
  PAYMENT_PENDING: "Waiting for payment to be confirmed",
  RESTAURANT_NOT_RESPONDING: "The restaurant has not accepted the order yet",
  KITCHEN_DELAY: "The restaurant is taking longer than usual to prepare the food",
  NO_RIDER_AVAILABLE: "No delivery partner was free nearby",
  DISPATCH_STALLED: "No delivery partner could be found for over 2 hours; our team needs to step in",
  RIDERS_DECLINING: "Several delivery partners declined or missed the delivery request",
  RIDER_ASSIGNMENT_SLOW: "Finding a delivery partner is taking longer than usual",
  RIDER_OFFLINE: "The delivery partner's app has stopped sending location updates",
  RIDER_DELAYED_TO_RESTAURANT: "The delivery partner is taking longer than expected to reach the restaurant",
  DELIVERY_IN_TRANSIT_SLOW: "The delivery partner is taking longer than expected on the way to you",
  CANCELLED: "The order was cancelled",
} as const;
export type ReasonCode = keyof typeof REASONS;

type Phase = "PAYMENT" | "RESTAURANT_ACCEPT" | "KITCHEN" | "RIDER_ASSIGNMENT" | "RIDER_TO_RESTAURANT" | "DELIVERY_TRANSIT";

export interface PhaseTiming {
  phase: Phase;
  expected_min: number;
  actual_min: number;
  over_min: number;
  done: boolean;
}

export interface DelayAnalysis {
  is_late: boolean;
  minutes_late: number;
  promised_at: string | null;
  reason_code: ReasonCode;
  reason: string;
  slowest_phase: Phase | null;
  phases: PhaseTiming[];
}

const mins = (a: Date, b: Date | number) => ((typeof b === "number" ? b : b.getTime()) - a.getTime()) / 60_000;
const r1 = (n: number) => Math.round(n * 10) / 10;

export function analyzeDelay(o: OrderRow, events: OrderEventRow[], riderOnline: boolean | null, now = Date.now()): DelayAnalysis {
  const promised = o.promised_at;
  const end = o.delivered_at?.getTime() ?? now;
  const isLate = Boolean(promised && o.status !== "CANCELLED" && end > promised.getTime());
  const minutesLate = isLate && promised ? Math.round(mins(promised, end)) : 0;
  const base = { is_late: isLate, minutes_late: minutesLate, promised_at: promised?.toISOString() ?? null };

  if (o.status === "CANCELLED") {
    return { ...base, is_late: false, minutes_late: 0, reason_code: "CANCELLED", reason: REASONS.CANCELLED, slowest_phase: null, phases: [] };
  }

  const travelMin = (roadKm({ lat: o.pickup_lat, lng: o.pickup_lng }, { lat: o.delivery_lat, lng: o.delivery_lng }) / env.ETA_DEFAULT_SPEED_KMH) * 60;
  const steps: Array<{ phase: Phase; from: Date | null; to: Date | null; expected: number }> = [
    { phase: "PAYMENT", from: o.created_at, to: o.paid_at, expected: 5 },
    { phase: "RESTAURANT_ACCEPT", from: o.paid_at, to: o.accepted_at, expected: 5 },
    { phase: "KITCHEN", from: o.accepted_at, to: o.ready_at, expected: env.PREP_MINUTES },
    { phase: "RIDER_ASSIGNMENT", from: o.ready_at, to: o.assigned_at, expected: 5 },
    { phase: "RIDER_TO_RESTAURANT", from: o.assigned_at, to: o.picked_up_at, expected: 10 },
    { phase: "DELIVERY_TRANSIT", from: o.picked_up_at, to: o.delivered_at, expected: travelMin * 1.5 + 3 },
  ];
  const phases: PhaseTiming[] = [];
  for (const s of steps) {
    if (!s.from) break; // this phase has not started
    const actual = s.to ? mins(s.from, s.to) : mins(s.from, now);
    phases.push({ phase: s.phase, expected_min: r1(s.expected), actual_min: r1(actual), over_min: r1(actual - s.expected), done: Boolean(s.to) });
  }

  const worst = phases.filter((p) => p.over_min > 0).sort((a, b) => b.over_min - a.over_min)[0];
  if (!worst) return { ...base, reason_code: "ON_TRACK", reason: REASONS.ON_TRACK, slowest_phase: null, phases };

  const count = (t: string) => events.filter((e) => e.type === t).length;
  let code: ReasonCode;
  switch (worst.phase) {
    case "PAYMENT":
      code = "PAYMENT_PENDING";
      break;
    case "RESTAURANT_ACCEPT":
      code = "RESTAURANT_NOT_RESPONDING";
      break;
    case "KITCHEN":
      code = "KITCHEN_DELAY";
      break;
    case "RIDER_ASSIGNMENT":
      code = count("DISPATCH_STALLED") > 0 && !worst.done ? "DISPATCH_STALLED" : count("NO_RIDER_AVAILABLE") > 0 ? "NO_RIDER_AVAILABLE" : count("OFFER_REJECTED") + count("OFFER_EXPIRED") >= 2 ? "RIDERS_DECLINING" : "RIDER_ASSIGNMENT_SLOW";
      break;
    case "RIDER_TO_RESTAURANT":
      code = !worst.done && riderOnline === false ? "RIDER_OFFLINE" : "RIDER_DELAYED_TO_RESTAURANT";
      break;
    default:
      code = !worst.done && riderOnline === false ? "RIDER_OFFLINE" : "DELIVERY_IN_TRANSIT_SLOW";
  }
  return { ...base, reason_code: code, reason: REASONS[code], slowest_phase: worst.phase, phases };
}
