import { test, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { InquiryPanel } from "../../packages/investigation/src/web/inquiry-panel";
import type { Report } from "../../packages/investigation/src/investigation/types";
test("panel labels background and gaps separately from model-proposed evidence", () => {
  const ref = {
    materialId: "m",
    hash: "h",
    revision: 1,
    startLine: 1,
    endLine: 1,
  };
  const report: Report = {
    facts: [],
    hypotheses: [],
    conflicts: [],
    missing: [],
    nextChecks: [],
    inquiry: {
      goal: "核对",
      scopeRevision: 1,
      targets: [{ id: "h1", role: "code", text: "假设", evidence: [ref] }],
      omittedTargets: 0,
      state: "reviewed",
      note: "引用匹配不等于根因确认",
    },
    hypothesisReviews: [
      {
        targetId: "h1",
        verdict: "unresolved",
        support: [],
        against: [],
        context: [
          {
            ref,
            quote: "数据库可能慢",
            sourceKind: "hypothesis",
            reason: "仅是待验证猜测",
          },
        ],
        limitations: [
          {
            ref,
            quote: "缺少耗时记录",
            sourceKind: "limitation",
            reason: "无法验证计时",
          },
        ],
        nextCheck: "补充记录",
      },
    ],
  };
  const html = renderToStaticMarkup(
    <InquiryPanel report={report} onEvidence={() => {}} />,
  );
  for (const text of [
    "假设、背景或前提（非支持/反证）",
    "证据缺口（非反证）",
    "仅是待验证猜测",
    "无法验证计时",
    "核对背景",
    "核对缺口",
    "不等于已确认根因",
  ])
    expect(html).toContain(text);
});

test("real local conflicts remain visibly tied to their role and material set", async () => {
  const { readFile } = await import("node:fs/promises");
  const { mergeWorkerReports } = await import(
    "../../packages/investigation/src/report/quality"
  );
  const { ReportReviewPanel } = await import(
    "../../packages/investigation/src/web/report-review-panel"
  );
  const workers = JSON.parse(
    await readFile(
      "tests/fixtures/real-output-replay/round-two-workers.json",
      "utf8",
    ),
  )[1].workers;
  const report = mergeWorkerReports(workers);
  expect(report.conflicts).toEqual([]);
  const html = renderToStaticMarkup(
    <ReportReviewPanel report={report} onEvidence={() => {}} />,
  );
  expect(html).toContain("该角色的局部冲突（非全局结论）");
  expect(html).toContain("不包含代码与注释");
  expect(html).toContain("request.log");
});
