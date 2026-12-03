import { test, expect } from "vitest";
import {
  decide,
  type RoutingInput,
} from "../../packages/investigation/src/routing/policy";
const capabilities = [
  {
    id: "small",
    selection: { provider: "fixture", model: "small" },
    qualityTier: 1,
    qualified: true,
    maximumPerCall: { currency: "CNY", units: 100n },
  },
  {
    id: "strong",
    selection: { provider: "fixture", model: "strong" },
    qualityTier: 2,
    qualified: true,
    maximumPerCall: { currency: "CNY", units: 300n },
  },
];
const base: RoutingInput = {
  task: { crossSource: false },
  coverage: { missing: [] },
  conflicts: [],
  failureKind: null,
  balance: { currency: "CNY", units: 1000n },
  remainingCalls: 12,
  deadline: 2000,
  now: 1000,
  capabilities,
  priorDecisions: [],
};
test("missing evidence asks for clarification without model escalation", () => {
  expect(decide({ ...base, coverage: { missing: ["logs"] } }).action).toBe(
    "clarify",
  );
});
test("network failure stops instead of escalating reasoning", () => {
  expect(decide({ ...base, failureKind: "network" }).action).toBe("stop");
});
test("observable structured-output failure permits one affordable qualified upgrade", () => {
  const result = decide({
    ...base,
    failureKind: "structure",
    currentSelection: capabilities[0].selection,
  });
  expect(result.action).toBe("upgrade");
  expect(result.selection?.model).toBe("strong");
});
test("a second upgrade for the same task is refused", () => {
  expect(
    decide({
      ...base,
      failureKind: "structure",
      currentSelection: capabilities[0].selection,
      priorDecisions: [{ action: "upgrade" }],
    }).action,
  ).toBe("stop");
});
test("one available configuration does not pretend a multi-model upgrade exists", () => {
  const d = decide({
    ...base,
    capabilities: [capabilities[0]],
    failureKind: "structure",
    currentSelection: capabilities[0].selection,
  });
  expect(d.action).toBe("single");
  expect(d.reasonCode).toBe("bounded-format-repair");
  expect(d.selection?.model).toBe("small");
});
test("call and time budgets stop work", () => {
  expect(decide({ ...base, remainingCalls: 0 }).action).toBe("stop");
  expect(decide({ ...base, now: 2000 }).action).toBe("stop");
});
test("cross-source work splits only when calls and concurrent reservations fit", () => {
  expect(decide({ ...base, task: { crossSource: true } }).action).toBe("split");
  expect(
    decide({
      ...base,
      task: { crossSource: true },
      balance: { currency: "CNY", units: 150n },
    }).action,
  ).toBe("single");
});
test("unqualified cheap configurations are never selected", () => {
  const result = decide({
    ...base,
    capabilities: [{ ...capabilities[0], qualified: false }, capabilities[1]],
  });
  expect(result.selection?.model).toBe("strong");
});
test("fixed strong baseline does not silently fall back to a cheap model", () => {
  expect(
    decide({
      ...base,
      strategy: "strong-single",
      balance: { currency: "CNY", units: 200n },
    }).action,
  ).toBe("stop");
});
test("unknown outcome pauses further work regardless of model confidence", () => {
  expect(decide({ ...base, failureKind: "unknown" }).action).toBe("stop");
});
test("fixed multi-agent strategy preserves its graph when it must run sequentially", () => {
  const d = decide({
    ...base,
    strategy: "strong-multi",
    task: { crossSource: true },
    balance: { currency: "CNY", units: 400n },
  });
  expect(d.action).toBe("split");
  expect(d.parallelism).toBe(1);
});
test("fixed baseline may repair format once with the same configuration", () => {
  const d = decide({
    ...base,
    strategy: "strong-single",
    failureKind: "structure",
    currentSelection: capabilities[1].selection,
  });
  expect(d.action).toBe("single");
  expect(d.selection?.model).toBe("strong");
  expect(d.reasonCode).toBe("bounded-format-repair");
});
test("no-split ablation remains single but preserves affordable repair upgrades", () => {
  expect(
    decide({ ...base, strategy: "dynamic-single", task: { crossSource: true } })
      .action,
  ).toBe("single");
  expect(
    decide({
      ...base,
      strategy: "dynamic-single",
      failureKind: "structure",
      currentSelection: capabilities[0].selection,
    }).action,
  ).toBe("upgrade");
});
test("presentation repair stays on the same model and cannot repeat", () => {
  const d = decide({
    ...base,
    failureKind: "presentation",
    currentSelection: capabilities[0].selection,
  });
  expect(d.action).toBe("single");
  expect(d.selection?.model).toBe("small");
  expect(d.reasonCode).toBe("bounded-presentation-repair");
  expect(
    decide({
      ...base,
      failureKind: "presentation",
      currentSelection: capabilities[0].selection,
      priorDecisions: [d],
    }).action,
  ).toBe("stop");
});

test("coordinator may reconcile existing evidence despite role-local missing fields", () => {
  const r = decide({
    ...base,
    task: { crossSource: false, role: "coordinator" },
    coverage: { missing: ["角色局部缺口"] },
    conflicts: ["两角色不同解释"],
  });
  expect(r.action).toBe("single");
  expect(r.selection).toBeDefined();
});

test("split budgets include one synthesis request and do not split with only two slots", () => {
  expect(
    decide({ ...base, task: { crossSource: true }, remainingCalls: 2 }).action,
  ).toBe("single");
  expect(
    decide({
      ...base,
      task: { crossSource: true },
      strategy: "strong-multi",
      remainingCalls: 2,
    }).action,
  ).toBe("stop");
  expect(
    decide({ ...base, task: { crossSource: true } }).costEstimate?.units,
  ).toBe(300n);
});

test("no-review ablation plans only the two worker slots without altering hard limits", () => {
  const d = decide({
    ...base,
    task: { crossSource: true, reviewEnabled: false },
    strategy: "strong-multi",
    remainingCalls: 2,
  });
  expect(d.action).toBe("split");
  expect(d.costEstimate?.units).toBe(600n);
});
