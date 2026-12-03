import { expect, test } from "vitest";
import { reviewRelationErrors } from "../../packages/investigation/src/report/relations";
const ref = {
  materialId: "m",
  revision: 1,
  hash: "h",
  startLine: 1,
  endLine: 1,
};
const review = (support: any[] = [], against: any[] = [], extra = {}) => ({
  facts: [],
  hypotheses: [],
  conflicts: [],
  missing: [],
  nextChecks: [],
  hypothesisReviews: [
    {
      targetId: "h1",
      verdict: "unresolved" as const,
      support,
      against,
      nextCheck: "核对调用链",
      ...extra,
    },
  ],
});
const quote = (sourceKind: string) => ({
  ref,
  quote: "来源文字",
  sourceKind,
  reason: "该记录说明当前证据的范围。",
});
test("hypotheses and missing-evidence declarations cannot serve as supporting or counter evidence", () => {
  for (const kind of ["hypothesis", "limitation", "context"])
    for (const side of ["support", "against"])
      expect(
        reviewRelationErrors(
          review(
            side === "support" ? [quote(kind)] : [],
            side === "against" ? [quote(kind)] : [],
          ),
          true,
        ),
      ).not.toEqual([]);
  expect(
    reviewRelationErrors(
      review([], [], {
        context: [quote("hypothesis")],
        limitations: [quote("limitation")],
      }),
      true,
    ),
  ).toEqual([]);
});
test("new model output requires classification and relation reason, old reports remain readable", () => {
  const legacy = review([{ ref, quote: "source" }]);
  expect(reviewRelationErrors(legacy, true).length).toBeGreaterThan(0);
  expect(reviewRelationErrors(legacy, false)).toEqual([]);
  expect(reviewRelationErrors(review([quote("observation")]), true)).toEqual(
    [],
  );
  expect(
    reviewRelationErrors(
      review([{ ...quote("observation"), reason: " " }]),
      true,
    ).length,
  ).toBeGreaterThan(0);
});
test("same quotation cannot be both support and counterevidence for the same target", () => {
  expect(
    reviewRelationErrors(
      review([quote("observation")], [quote("observation")]),
      true,
    ).length,
  ).toBeGreaterThan(0);
});

test("rendered review separates background and missing evidence with explanations", async () => {
  const { renderReport } = await import(
    "../../packages/investigation/src/report/render"
  );
  const report = review([], [], {
    context: [quote("hypothesis")],
    limitations: [quote("limitation")],
  });
  const text = renderReport({
    id: "i",
    status: "partial",
    report: {
      ...report,
      inquiry: {
        goal: "核对",
        scopeRevision: 1,
        targets: [{ id: "h1", role: "code", text: "候选", evidence: [ref] }],
        omittedTargets: 0,
        state: "reviewed",
        note: "模型提出的关系未独立核实",
      },
    },
    cost: { currency: "CNY", settled: "0", reserved: "0", unknown: "0" },
  });
  expect(text).toContain("假设、背景或前提");
  expect(text).toContain("证据缺口（非反证）");
  expect(text).toContain("该记录说明当前证据的范围");
});

test("changing the enclosing line range cannot turn one quote into both directions", () => {
  const q = quote("observation");
  expect(
    reviewRelationErrors(
      review([q], [{ ...q, ref: { ...ref, endLine: 2 } }]),
      true,
    ).length,
  ).toBeGreaterThan(0);
  const legacy = { ref, quote: "source" };
  expect(reviewRelationErrors(review([legacy], [legacy]), false)).toEqual([]);
});
