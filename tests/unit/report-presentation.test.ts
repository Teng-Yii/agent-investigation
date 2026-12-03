import { test, expect } from "vitest";
import {
  presentationErrors,
  reportOutputInstruction,
} from "../../packages/investigation/src/report/presentation";
const scope = {
  project: "authorized-smoke",
  environment: "synthetic",
  version: "v42",
  timeStart: "2026-11-12T00:00:00Z",
  timeEnd: "2026-11-12T01:00:00Z",
  revision: 1,
};
const report = (text: string) => ({
  facts: [{ text, evidence: [] }],
  hypotheses: [],
  conflicts: [],
  missing: ["缺少真实运行证据"],
  nextChecks: ["补充日志"],
});
test("observed English report and project-as-environment statement are rejected", () => {
  const errors = presentationErrors(
    report("Scope is synthetic environment 'authorized-smoke', version v42."),
    scope,
  );
  expect(errors).toContain("NON_CHINESE_PROSE");
  expect(errors).toContain("SCOPE_ENVIRONMENT_MISMATCH");
});
test("Chinese direct scope assertions cannot swap project and environment", () => {
  expect(
    presentationErrors(
      report("本次项目为 synthetic，环境为 authorized-smoke，版本为 v42。"),
      scope,
    ),
  ).toContain("SCOPE_PROJECT_MISMATCH");
  expect(
    presentationErrors(report("本次环境为 authorized-smoke。"), scope),
  ).toContain("SCOPE_ENVIRONMENT_MISMATCH");
});
test("technical source literals and correct Chinese descriptions remain allowed", () => {
  expect(
    presentationErrors(
      report("本次项目为 authorized-smoke，环境为 synthetic，版本为 v42。"),
      scope,
    ),
  ).toEqual([]);
  expect(
    presentationErrors(
      report(
        "日志原文为 `environment=production`，与当前环境 synthetic 不同，需核查来源。",
      ),
      scope,
    ),
  ).toEqual([]);
});
test("every narrative field is checked and a wrong explicit scope object is rejected", () => {
  expect(
    presentationErrors(
      {
        ...report("观察到超时"),
        nextChecks: ["Check the downstream service response"],
      },
      scope,
    ),
  ).toContain("NON_CHINESE_PROSE");
  expect(
    presentationErrors(
      {
        ...report("观察到超时"),
        scope: { ...scope, environment: "authorized-smoke" },
      },
      scope,
    ),
  ).toContain("SCOPE_SNAPSHOT_MISMATCH");
});
test("instruction identifies distinct fields without treating selected scope as deployed truth", () => {
  const text = reportOutputInstruction(scope);
  expect(text).toContain("简体中文");
  expect(text).toContain("项目标识");
  expect(text).toContain("环境标识");
  expect(text).toContain("不等于已验证");
});
test("inline-code formatting cannot hide a swapped current scope identifier", () => {
  expect(
    presentationErrors(report("本次环境为 `authorized-smoke`。"), scope),
  ).toContain("SCOPE_ENVIRONMENT_MISMATCH");
  expect(
    presentationErrors(
      report("当前环境为 `synthetic`，开始时间为 `2026-11-12T00:00:00Z`。"),
      scope,
    ),
  ).toEqual([]);
});
test("export scope uses trusted fields instead of model prose", async () => {
  const { renderReport } = await import(
    "../../packages/investigation/src/report/render"
  );
  const out = renderReport({
    id: "fixture",
    scope,
    status: "partial",
    report: report("观察到超时"),
    cost: { currency: "CNY", settled: "0", unknown: "0", reserved: "0" },
  });
  expect(out).toContain("项目：authorized-smoke");
  expect(out).toContain("环境：synthetic");
  expect(out).toContain("范围修订：1");
  expect(out).toContain("不等于实际部署已验证");
});
test("explicit historical or quoted material scope is not mistaken for current scope", () => {
  expect(
    presentationErrors(
      report("本次环境为 synthetic；历史材料环境为 production，仅供对比。"),
      scope,
    ),
  ).toEqual([]);
  expect(
    presentationErrors(
      report("当前环境为 synthetic，历史材料环境为 production，不能混用。"),
      scope,
    ),
  ).toEqual([]);
});
test("Chinese error summary may retain a clearly quoted technical diagnostic", () => {
  expect(
    presentationErrors(
      {
        ...report("观察到超时"),
        missing: [
          "执行阶段未完成，技术诊断：`Agent report failed validation: NON_CHINESE_PROSE`。",
        ],
      },
      scope,
    ),
  ).toEqual([]);
});
