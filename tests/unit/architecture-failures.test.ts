import { test, expect } from "vitest";
import { validateTaskReport } from "../../packages/investigation/src/tasks/report-contract";
import { renderReport } from "../../packages/investigation/src/report/render";
const scope = {
  project: "p",
  environment: "test",
  version: "v1",
  revision: 1,
  timeStart: "2026-11-15T00:00:00Z",
  timeEnd: "2026-11-15T01:00:00Z",
};
const report = {
  facts: [],
  hypotheses: [],
  conflicts: [],
  missing: ["This is a demo observation"],
  nextChecks: [],
};
test("legacy language policy filters the entire typed language issue, never scope failures", async () => {
  const store = {} as any;
  expect(
    (await validateTaskReport(report, scope, store, [], "demo-legacy")).valid,
  ).toBe(true);
  const real = await validateTaskReport(report, scope, store, []);
  expect(real.valid).toBe(false);
  expect((real as any).issues[0]).toMatchObject({
    code: "NON_CHINESE_PROSE",
    path: "/missing/0",
  });
  expect(
    (
      await validateTaskReport(
        { ...report, missing: ["Current environment is production"] },
        scope,
        store,
        [],
        "demo-legacy",
      )
    ).valid,
  ).toBe(false);
});
test("report presents execution failure separately from evidence gaps", () => {
  const text = renderReport({
    id: "i",
    status: "partial",
    cost: { currency: "CNY", settled: "0", reserved: "0", unknown: "0" },
    report: {
      ...report,
      failures: [
        {
          role: "code",
          stage: "validation",
          repairAttempted: true,
          taskId: "task1",
          issues: [
            {
              code: "NON_CHINESE_PROSE",
              path: "/conflicts/0",
              message: "请中文转述",
            },
          ],
        },
      ],
    },
  } as any);
  expect(text).toContain("执行失败");
  expect(text).toContain("/conflicts/0");
  expect(text).toContain("请中文转述");
  expect(text).toContain("task1");
});
test("validation diagnostics survive isolated JSON transport without exposing generic errors", async () => {
  const m = await import("../../packages/investigation/src/report/issues");
  const original = new m.ReportValidationError(
    [
      {
        code: "NON_CHINESE_PROSE",
        path: "/conflicts/0",
        message: "请中文转述",
      },
    ],
    true,
  );
  const restored = (m as any).restoreWorkerError(
    JSON.parse(JSON.stringify((m as any).workerErrorPayload(original))),
  );
  expect(restored).toBeInstanceOf(m.ReportValidationError);
  expect(restored.issues).toEqual(original.issues);
  expect(restored.repairAttempted).toBe(true);
  expect(
    JSON.stringify((m as any).workerErrorPayload(new Error("secret-no-echo"))),
  ).not.toContain("secret-no-echo");
});
