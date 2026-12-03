import { test, expect } from "vitest";
import { validateReport } from "../../packages/investigation/src/report/validate";
import {
  attachInquiry,
  reviewTargets,
} from "../../packages/investigation/src/report/inquiry";
const scope = {
    project: "x",
    environment: "test",
    version: "1",
    revision: 1,
    timeStart: "2026-11-13T00:00:00Z",
    timeEnd: "2026-11-13T01:00:00Z",
  },
  ref = { materialId: "m", hash: "h", revision: 1, startLine: 1, endLine: 1 };
const base = {
  facts: [{ text: "观察", evidence: [ref] }],
  hypotheses: [],
  missing: [],
  nextChecks: [],
  conflicts: [],
};
const store: any = {
  get: async () => ({ scope, kind: "log" }),
  readEvidence: async () => "pool_wait=2ms",
};
test("review rejects fabricated quotations and unsupported verdict", async () => {
  const r = {
    ...base,
    hypothesisReviews: [
      {
        targetId: "h_code_1",
        verdict: "supported" as const,
        support: [{ ref, quote: "pool_wait=200ms" }],
        against: [],
        nextCheck: "核对",
      },
    ],
  };
  expect((await validateReport(r, scope, store, ["m"])).valid).toBe(false);
  r.hypothesisReviews[0].support[0].quote = "pool_wait=2ms";
  expect((await validateReport(r, scope, store, ["m"])).valid).toBe(true);
  r.hypothesisReviews[0].support = [];
  expect((await validateReport(r, scope, store, ["m"])).valid).toBe(false);
});
test("missing or unknown target reviews do not become completed evidence", () => {
  const { targets, omitted } = reviewTargets([
    { role: "code", materials: ["code"], report: base },
    { role: "log", materials: ["log"], report: base },
  ]);
  expect(targets).toHaveLength(2);
  const r = attachInquiry(base, "问题", 1, targets, omitted);
  expect(r.inquiry?.state).toBe("incomplete");
  expect(r.facts).toEqual(base.facts);
});

test("review IDs and bounded coverage are explicit rather than silently dropped", () => {
  const many = {
    ...base,
    hypotheses: Array.from({ length: 5 }, (_, i) => ({
      text: "假设" + i,
      evidence: [ref],
    })),
  };
  const set = reviewTargets([
    { role: "code", materials: ["c"], report: many },
    { role: "log", materials: ["l"], report: many },
  ]);
  expect(set.targets).toHaveLength(6);
  expect(set.omitted).toBe(4);
  const checked = {
    ...base,
    hypothesisReviews: [
      {
        targetId: "foreign",
        verdict: "supported" as const,
        support: [{ ref, quote: "pool_wait=2ms" }],
        against: [],
        nextCheck: "验证",
      },
    ],
  };
  expect(
    attachInquiry(base, "问题", 1, set.targets, set.omitted, checked).inquiry
      ?.state,
  ).toBe("incomplete");
});

test("out-of-selection quote refs are rejected before reading their text", async () => {
  let reads = 0;
  const denied: any = {
    get: async () => {
      throw Error("must not read");
    },
    readEvidence: async () => {
      reads++;
      return "private";
    },
  };
  const r = {
    ...base,
    facts: [],
    hypothesisReviews: [
      {
        targetId: "h_code_1",
        verdict: "supported" as const,
        support: [{ ref, quote: "private" }],
        against: [],
        nextCheck: "核对",
      },
    ],
  };
  expect((await validateReport(r, scope, denied, [])).valid).toBe(false);
  expect(reads).toBe(0);
});

test("a review cannot use whitespace as a supporting quotation", async () => {
  const r = {
    ...base,
    hypothesisReviews: [
      {
        targetId: "h_code_1",
        verdict: "supported" as const,
        support: [{ ref, quote: " " }],
        against: [],
        nextCheck: "核对",
      },
    ],
  };
  expect((await validateReport(r, scope, store, ["m"])).valid).toBe(false);
});

test("review next actions obey the same current-scope and Chinese presentation contract", async () => {
  const { validateGeneratedReport } = await import(
    "../../packages/investigation/src/report/presentation"
  );
  for (const nextCheck of [
    "当前环境为 production，请排查",
    "This is an English only action",
  ]) {
    const r = {
      ...base,
      hypothesisReviews: [
        {
          targetId: "h_code_1",
          verdict: "unresolved" as const,
          support: [],
          against: [],
          nextCheck,
        },
      ],
    };
    expect((await validateGeneratedReport(r, scope, store, ["m"])).valid).toBe(
      false,
    );
  }
});

test("limitations remain distinct, are source checked and cannot resolve a hypothesis", async () => {
  const q = {
    ref,
    quote: "pool_wait=2ms",
    sourceKind: "limitation" as const,
    reason: "缺少其他阶段的记录",
  };
  const r = {
    ...base,
    hypothesisReviews: [
      {
        targetId: "h1",
        verdict: "unresolved" as const,
        support: [],
        against: [],
        limitations: [q],
        context: [],
        nextCheck: "补充调用链",
      },
    ],
  };
  expect((await validateReport(r, scope, store, ["m"])).valid).toBe(true);
  r.hypothesisReviews[0].limitations[0] = {
    ...q,
    ref: { ...ref, materialId: "foreign" },
  };
  expect((await validateReport(r, scope, store, ["m"])).valid).toBe(false);
});
