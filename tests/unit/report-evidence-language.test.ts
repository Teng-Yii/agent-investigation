import { test, expect } from "vitest";
import { validateGeneratedReport } from "../../packages/investigation/src/report/presentation";
const scope = {
  project: "fixture",
  environment: "test",
  version: "v1",
  revision: 1,
  timeStart: "2026-11-12T00:00:00Z",
  timeEnd: "2026-11-12T01:00:00Z",
};
const ref = {
  materialId: "m",
  hash: "h",
  revision: 1,
  startLine: 1,
  endLine: 1,
};
const quote = "SYNTHETIC RECOVERY FACT request_id=fixture pool_wait_ms=3100";
const store: any = {
  get: async () => ({ scope, kind: "log" }),
  readEvidence: async () => quote,
};
function report(text: string) {
  return {
    facts: [{ text, evidence: [ref] }],
    hypotheses: [],
    conflicts: [],
    missing: [],
    nextChecks: [],
  };
}
test("verified English source may follow Chinese explanation without backticks", async () => {
  expect(
    (
      await validateGeneratedReport(
        report("原始记录完整引用：" + quote),
        scope,
        store,
        ["m"],
      )
    ).valid,
  ).toBe(true);
});
test("unverified English prose and English-only source remain rejected", async () => {
  for (const text of ["中文说明：This is invented English narrative", quote])
    expect(
      (await validateGeneratedReport(report(text), scope, store, ["m"])).errors,
    ).toContain("NON_CHINESE_PROSE");
});
test("evidence whitelist and stale reference fail before quote exemptions", async () => {
  expect(
    (await validateGeneratedReport(report("原文：" + quote), scope, store, []))
      .valid,
  ).toBe(false);
  const stale = {
    ...store,
    readEvidence: async () => {
      throw Error("Evidence revision or hash mismatch");
    },
  };
  expect(
    (
      await validateGeneratedReport(report("原文：" + quote), scope, stale, [
        "m",
      ])
    ).valid,
  ).toBe(false);
});

test("identical text cannot borrow another claim or field evidence exemption", async () => {
  const text = "原文：" + quote;
  const ownStore: any = {
    ...store,
    readEvidence: async (r: any) =>
      r.startLine === 1 ? quote : "different source",
  };
  const valid = { text, evidence: [ref] },
    invalid = { text, evidence: [{ ...ref, startLine: 2, endLine: 2 }] };
  for (const facts of [
    [valid, invalid],
    [invalid, valid],
  ])
    expect(
      (
        await validateGeneratedReport(
          { ...report(text), facts },
          scope,
          ownStore,
          ["m"],
        )
      ).errors,
    ).toContain("NON_CHINESE_PROSE");
  expect(
    (
      await validateGeneratedReport(
        { ...report(text), missing: [text] },
        scope,
        ownStore,
        ["m"],
      )
    ).errors,
  ).toContain("NON_CHINESE_PROSE");
});

test("quoted source scope wording is not a current scope assertion", async () => {
  const source =
    "Time/version scope is user-selected, not verified deployment.";
  const actual: any = { ...store, readEvidence: async () => source };
  const text =
    'current.log 第3行明确说明 "' +
    source +
    '"，日志属于合成样本，不能证明实际部署状态。';
  expect(
    (await validateGeneratedReport(report(text), scope, actual, ["m"])).valid,
  ).toBe(true);
  expect(
    (
      await validateGeneratedReport(
        report(text + " 当前版本为 wrong-version。"),
        scope,
        actual,
        ["m"],
      )
    ).errors,
  ).toContain("SCOPE_VERSION_MISMATCH");
});

test("source matching alone cannot exempt an unquoted current-version assertion", async () => {
  const text = "当前版本为 wrong-version。";
  const actual: any = { ...store, readEvidence: async () => text };
  expect(
    (await validateGeneratedReport(report(text), scope, actual, ["m"])).errors,
  ).toContain("SCOPE_VERSION_MISMATCH");
});
