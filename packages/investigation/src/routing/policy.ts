import type { Money } from "../budget/types.js";
import type { ModelSelection } from "../runtime/port.js";
import {
  qualifiedCapabilities,
  selectionKey,
  type ModelCapability,
} from "./model-capabilities.js";
export type Strategy =
  | "dynamic"
  | "strong-single"
  | "strong-multi"
  | "tiered"
  | "dynamic-single";
export interface Decision {
  action: "single" | "split" | "upgrade" | "clarify" | "stop";
  ruleId: string;
  reasonCode: string;
  selection?: ModelSelection;
  costEstimate?: Money;
  parallelism?: 1 | 2;
  candidates: string[];
}
export interface RoutingInput {
  task: { crossSource: boolean; role?: string; reviewEnabled?: boolean };
  coverage: { missing: string[] };
  conflicts: string[];
  failureKind: null | "network" | "unknown" | "structure" | "presentation";
  balance: Money;
  remainingCalls: number;
  deadline: number;
  now: number;
  capabilities: ModelCapability[];
  priorDecisions: { action: string; reasonCode?: string }[];
  currentSelection?: ModelSelection;
  strategy?: Strategy;
}
export function decide(input: RoutingInput): Decision {
  const caps = qualifiedCapabilities(
      input.capabilities,
      input.balance.currency,
    ),
    candidates = caps.map((c) => c.id),
    strategy = input.strategy ?? "dynamic";
  const stop = (reasonCode: string): Decision => ({
    action: "stop",
    ruleId: "budget-router-v1",
    reasonCode,
    candidates,
  });
  if (input.now >= input.deadline) return stop("deadline");
  if (input.remainingCalls <= 0) return stop("call-limit");
  if (input.failureKind === "network" || input.failureKind === "unknown")
    return stop("reconcile-outcome");
  if (input.coverage.missing.length && input.task.role !== "coordinator")
    return {
      action: "clarify",
      ruleId: "budget-router-v1",
      reasonCode: "missing-evidence",
      candidates,
    };
  if (!caps.length) return stop("no-qualified-model");
  if (input.task.role === "coordinator" && input.failureKind === null) {
    const chosen = caps[0];
    if (chosen.maximumPerCall.units > input.balance.units)
      return stop("insufficient-budget");
    return {
      action: "single",
      ruleId: "budget-router-v1",
      reasonCode: "cross-source-review",
      selection: chosen.selection,
      costEstimate: chosen.maximumPerCall,
      candidates,
    };
  }
  if (
    input.failureKind === "structure" ||
    input.failureKind === "presentation" ||
    input.conflicts.length
  ) {
    if (
      input.priorDecisions.some(
        (d) =>
          d.action === "upgrade" ||
          ["bounded-format-repair", "bounded-presentation-repair"].includes(
            d.reasonCode ?? "",
          ),
      )
    )
      return stop("upgrade-limit");
    const current = caps.find(
      (c) =>
        input.currentSelection &&
        selectionKey(c.selection) === selectionKey(input.currentSelection),
    );
    const next =
      input.failureKind !== "presentation" &&
      (strategy === "dynamic" || strategy === "dynamic-single")
        ? caps.find(
            (c) =>
              c.qualityTier >
                (current?.qualityTier ?? Number.MAX_SAFE_INTEGER) &&
              c.maximumPerCall.units <= input.balance.units,
          )
        : undefined;
    if (next)
      return {
        action: "upgrade",
        ruleId: "budget-router-v1",
        reasonCode: "observable-output-failure",
        selection: next.selection,
        costEstimate: next.maximumPerCall,
        candidates,
      };
    if (
      (input.failureKind === "structure" ||
        input.failureKind === "presentation") &&
      current &&
      current.maximumPerCall.units <= input.balance.units
    )
      return {
        action: "single",
        ruleId: "budget-router-v1",
        reasonCode:
          input.failureKind === "presentation"
            ? "bounded-presentation-repair"
            : "bounded-format-repair",
        selection: current.selection,
        costEstimate: current.maximumPerCall,
        candidates,
      };
    return stop("no-affordable-upgrade");
  }
  const reviewCalls = input.task.reviewEnabled === false ? 0 : 1;
  const strongest = [...caps].sort(
    (a, b) =>
      b.qualityTier - a.qualityTier ||
      (a.maximumPerCall.units < b.maximumPerCall.units
        ? -1
        : a.maximumPerCall.units > b.maximumPerCall.units
          ? 1
          : a.id.localeCompare(b.id)),
  )[0];
  const chosen =
    strategy === "strong-single" ||
    strategy === "strong-multi" ||
    (strategy === "tiered" && input.task.role === "code")
      ? strongest
      : caps[0];
  if (chosen.maximumPerCall.units > input.balance.units)
    return stop("insufficient-budget");
  if (
    input.task.crossSource &&
    (strategy === "strong-multi" || strategy === "tiered")
  ) {
    if (input.remainingCalls < 2 + reviewCalls) return stop("call-limit");
    if (strongest.maximumPerCall.units > input.balance.units)
      return stop("insufficient-budget");
    const workerReservation =
      strategy === "tiered"
        ? strongest.maximumPerCall.units + caps[0].maximumPerCall.units
        : strongest.maximumPerCall.units * 2n;
    const total =
      workerReservation + BigInt(reviewCalls) * caps[0].maximumPerCall.units;
    return {
      action: "split",
      ruleId: "budget-router-v1",
      reasonCode:
        total <= input.balance.units
          ? "independent-evidence-sources"
          : workerReservation <= input.balance.units
            ? "staged-review-budget"
            : "sequential-budget-reuse",
      selection: chosen.selection,
      costEstimate: { currency: input.balance.currency, units: total },
      parallelism: workerReservation <= input.balance.units ? 2 : 1,
      candidates,
    };
  }
  if (
    input.task.crossSource &&
    strategy !== "strong-single" &&
    strategy !== "dynamic-single" &&
    input.remainingCalls >= 2 + reviewCalls
  ) {
    const workerReservation =
      strategy === "tiered"
        ? strongest.maximumPerCall.units + caps[0].maximumPerCall.units
        : chosen.maximumPerCall.units * 2n;
    const total =
      workerReservation + BigInt(reviewCalls) * caps[0].maximumPerCall.units;
    if (workerReservation <= input.balance.units)
      return {
        action: "split",
        ruleId: "budget-router-v1",
        reasonCode:
          total <= input.balance.units
            ? "independent-evidence-sources"
            : "staged-review-budget",
        selection: chosen.selection,
        costEstimate: { currency: input.balance.currency, units: total },
        parallelism: 2,
        candidates,
      };
  }
  return {
    action: "single",
    ruleId: "budget-router-v1",
    reasonCode: input.task.crossSource
      ? "bounded-fanout"
      : "single-task-sufficient",
    selection: chosen.selection,
    costEstimate: chosen.maximumPerCall,
    candidates,
  };
}
