import { test, expect } from "vitest";
import {
  mergeWorkerReports,
  reviewMaterialClaims,
} from "../../packages/investigation/src/report/quality";
import { reportStructureErrors } from "../../packages/investigation/src/report/contract";
const claim = {
  text: "静态推断：资源占用可能增加",
  evidence: [
    { materialId: "fixture", hash: "h", revision: 1, startLine: 1, endLine: 1 },
  ],
};
const report = (n: number) => ({
  facts: Array.from({ length: n }, () => ({ ...claim })),
  hypotheses: [],
  missing: [],
  nextChecks: [],
  conflicts: [],
});
test("two valid worker outputs fit aggregate contract without losing claims", () => {
  const r = report(30);
  expect(reportStructureErrors(r)).toEqual([]);
  const out = mergeWorkerReports([
    { role: "code", materials: ["code"], report: r },
    { role: "log", materials: ["log"], report: r },
  ]);
  expect(out.facts).toHaveLength(60);
  expect(reportStructureErrors(out, "aggregate")).toEqual([]);
  expect(reportStructureErrors(out)).not.toEqual([]);
});
test("reclassification remains bounded and preserves all valid worker claims", async () => {
  const r = {
    ...report(50),
    hypotheses: Array.from({ length: 50 }, () => ({ ...claim })),
  };
  const out = await reviewMaterialClaims(r, async () => "source");
  expect(out.hypotheses).toHaveLength(100);
  expect(reportStructureErrors(out, "aggregate")).toEqual([]);
  expect(
    reportStructureErrors(
      { ...out, hypotheses: Array(201).fill(claim) },
      "aggregate",
    ),
  ).not.toEqual([]);
});
