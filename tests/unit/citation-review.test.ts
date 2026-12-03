import { test, expect } from "vitest";
import {
  citationReviewPrompt,
  needsCitationReview,
} from "../../packages/investigation/src/report/citation-review";
import type {
  Report,
  EvidenceRef,
} from "../../packages/investigation/src/investigation/types";
const a: EvidenceRef = {
    materialId: "a",
    revision: 1,
    hash: "ha",
    startLine: 1,
    endLine: 1,
  },
  b: EvidenceRef = { ...a, materialId: "b", hash: "hb" };
const report: Report = {
  facts: [{ text: "观测", evidence: [a] }],
  hypotheses: [{ text: "待验证判断", evidence: [b] }],
  missing: [],
  conflicts: [],
  nextChecks: [],
};
test("review packet keeps each claim bound to its own exact source excerpt", async () => {
  const prompt = await citationReviewPrompt(
    report,
    async (r) => (r.materialId === "a" ? "observed_a=18" : "configured_b=2"),
    ["a", "b"],
    "OUTPUT_SCHEMA={}",
  );
  const payload = JSON.parse(prompt!.split("\nCITATION_REVIEW_INPUT=")[1]);
  expect(payload.bindings).toEqual([
    { path: "/facts/0", sources: [0] },
    { path: "/hypotheses/0", sources: [1] },
  ]);
  expect(payload.sources.map((s: { text: string }) => s.text)).toEqual([
    "observed_a=18",
    "configured_b=2",
  ]);
  expect(report.hypotheses[0].evidence).toEqual([b]);
});
test("oversized review packet is declined rather than cutting source text", async () => {
  expect(
    await citationReviewPrompt(
      report,
      async () => "测".repeat(6000),
      ["a", "b"],
      "OUTPUT_SCHEMA={}",
    ),
  ).toBeNull();
});
test("out-of-selection review references cannot cause a material read", async () => {
  let reads = 0;
  await expect(
    citationReviewPrompt(
      report,
      async () => {
        reads++;
        return "never";
      },
      [],
      "OUTPUT_SCHEMA={}",
    ),
  ).rejects.toThrow("outside selection");
  expect(reads).toBe(0);
});
test("only hypothesis reports with multiple inputs or authorized source access need self-review", () => {
  const one = { materials: [{ id: "a", name: "a", ref: a, preview: "" }] };
  expect(needsCitationReview(one, report)).toBe(false);
  expect(needsCitationReview({ ...one, sourceIds: ["source"] }, report)).toBe(
    true,
  );
  expect(
    needsCitationReview(
      { ...one, sourceIds: ["source"], reviewTargets: [] },
      report,
    ),
  ).toBe(false);
  expect(
    needsCitationReview(
      { ...one, sourceIds: ["source"] },
      { ...report, hypotheses: [] },
    ),
  ).toBe(false);
});
