import { test, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { readFile } from "node:fs/promises";
import { RunResult } from "../../packages/investigation/src/web/personal/report.js";
import {
  displayAmount,
  reportOverview,
} from "../../packages/investigation/src/web/shared/report-summary.js";
import type { RunDetail } from "../../packages/investigation/src/web/personal/api.js";
const empty = {
  facts: [],
  hypotheses: [],
  conflicts: [],
  missing: [],
  nextChecks: [],
};
const cost = { currency: "CNY", settled: "54787", reserved: "0", unknown: "0" };
const render = (run: RunDetail) =>
  renderToStaticMarkup(
    <RunResult run={run} materials={[]} onEvidence={() => {}} />,
  );

test("historical reports retain every hypothesis, source review and estimated amount in the current personal UI", async () => {
  const c = JSON.parse(
    await readFile(
      "tests/fixtures/report-replay/team-real-pilot-r7-20261116-results.json",
      "utf8",
    ),
  ).cases[1];
  const before = JSON.stringify(c.report);
  const html = render({
    id: c.id,
    status: c.status,
    report: c.report,
    cost,
    billingBasis: "peak-price-upper-bound",
    scope: c.scope,
    history: [],
  });
  expect(html).toContain("交叉评议已完成，判断仍需人工核实");
  expect(html).toContain("待验证假设");
  expect(html).toContain("模型交叉评议（待人工核实）");
  expect(html).toContain("查看引用：");
  expect(html).toContain("0.054787");
  expect(html).toContain("累计费用上界");
  for (const claim of c.report.hypotheses)
    expect(html).toContain(
      claim.text
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;"),
    );
  expect(JSON.stringify(c.report)).toBe(before);
});
test("execution failure overrides a reviewed flag and preserves diagnostic code, path and repair state", () => {
  const run: RunDetail = {
    id: "i",
    status: "partial",
    cost,
    history: [],
    report: {
      ...empty,
      inquiry: {
        goal: "问题",
        scopeRevision: 1,
        targets: [],
        omittedTargets: 0,
        state: "reviewed",
        note: "",
      },
      failures: [
        {
          role: "code",
          stage: "validation",
          repairAttempted: false,
          issues: [
            {
              code: "SYNTHETIC_VALIDATION",
              path: "/hypotheses/0/text",
              message: "请收窄配置前提的结论",
            },
          ],
        },
      ],
    },
  };
  expect(reportOverview(run)).toContain("执行失败");
  const html = render(run);
  expect(html).toContain("请收窄配置前提的结论");
  expect(html).toContain("SYNTHETIC_VALIDATION");
  expect(html).toContain("/hypotheses/0/text");
  expect(html).toContain("未尝试修正");
});
test("amount rendering stays exact beyond floating point integer precision", () => {
  expect(displayAmount("0")).toBe("0");
  expect(displayAmount("1000000")).toBe("1");
  expect(displayAmount("9007199254740993")).toBe("9007199254.740993");
});
test("current personal report escapes text rather than treating it as markup", () => {
  const html = render({
    id: "i",
    status: "partial",
    cost,
    history: [],
    report: {
      ...empty,
      hypotheses: [{ text: "<script>alert(1)</script>", evidence: [] }],
    },
  });
  expect(html).not.toContain("<script>");
  expect(html).toContain("&lt;script&gt;");
});
