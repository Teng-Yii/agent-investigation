import { test, expect } from "vitest";
import { readFile } from "node:fs/promises";
import { parseReportJson } from "../../packages/investigation/src/report/json";
import { renderTaskBrief } from "../../packages/investigation/src/tasks/brief";
import { presentationErrors } from "../../packages/investigation/src/report/presentation";
const load = async () =>
  JSON.parse(
    await readFile(
      "tests/fixtures/report-replay/team-real-pilot-r5-20261115-results.json",
      "utf8",
    ),
  );
const empty = {
  facts: [],
  hypotheses: [],
  conflicts: [],
  missing: [],
  nextChecks: [],
};
test("all four real malformed objects remain rejected with bounded syntax location feedback", async () => {
  const { cases } = await load();
  let count = 0;
  for (const c of cases)
    for (const o of c.outputs.filter(
      (o: any) => o.input.role === "coordinator",
    ))
      for (const r of o.replies.filter((r: any) => r.finish.includes("stop"))) {
        expect(() => parseReportJson(r.text)).toThrow(
          /JSON_SYNTAX.*position=\d+.*对象成员/,
        );
        count++;
      }
  expect(count).toBe(4);
});
test("generation prompt carries a valid full object skeleton with exactly the bound targets", async () => {
  const c = (await load()).cases[0],
    input = c.outputs.find((o: any) => o.input.role === "coordinator").input;
  const brief = renderTaskBrief(input),
    line = brief.split("\n").find((x) => x.startsWith("OUTPUT_TEMPLATE="));
  expect(line).toBeDefined();
  const template = parseReportJson(
    line!.slice("OUTPUT_TEMPLATE=".length),
  ) as any;
  expect(Object.keys(template.reviews)).toEqual(
    input.reviewTargets.map((t: any) => t.id),
  );
  expect(brief).toContain("不得在成员之间增加");
  expect(
    Object.values(template.reviews).every((r: any) => r.nextCheck === ""),
  ).toBe(true);
});
test("real natural scope expression passes while actual environment/version substitutions fail", async () => {
  const c = (await load()).cases[1],
    o = c.outputs.find((o: any) => o.input.role === "log"),
    r = JSON.parse(o.replies.find((r: any) => r.finish.includes("stop")).text);
  const text = r.conflicts[0];
  expect(presentationErrors({ ...empty, conflicts: [text] }, c.scope)).toEqual(
    [],
  );
  for (const text of [
    "当前调查环境=production。",
    "当前调查环境=pilot-v103。",
    "当前调查范围是生产环境 pilot-v103 修订号=1。",
    "当前调查范围是验收环境 wrong-version 修订号=1。",
    "当前调查范围是验收环境 pilot-v103 修订号=2。",
  ])
    expect(
      presentationErrors({ ...empty, conflicts: [text] }, c.scope).length,
    ).toBeGreaterThan(0);
});
test("real residual-time assertion is rejected, not fixed by a disclaimer or an uncited definition", async () => {
  const c = (await load()).cases[1],
    claim = c.report.hypotheses.find((h: any) => h.text.includes("96"));
  expect(
    presentationErrors({ ...empty, hypotheses: [claim] }, c.scope),
  ).toContain("TIMING_RESIDUAL_WITHOUT_EVIDENCE");
  for (const text of [
    "相差96ms，这部分耗时未被归因，不能据此推断剩余耗时的构成。",
    "差额96ms未归因。",
    "剩余耗时为96ms。",
  ])
    expect(
      presentationErrors(
        { ...empty, hypotheses: [{ text, evidence: [] }] },
        c.scope,
      ),
    ).toContain("TIMING_RESIDUAL_WITHOUT_EVIDENCE");
});
test("numeric comparison and explicit negative claim stay valid; residual observation must be cited and match", async () => {
  const scope = (await load()).cases[1].scope;
  for (const text of [
    "数字相差96，但计时口径未知，不能确认存在独立耗时段。",
    "不能把96ms差值当作未归因耗时。",
  ])
    expect(
      presentationErrors(
        { ...empty, hypotheses: [{ text, evidence: [] }] },
        scope,
      ),
    ).toEqual([]);
  const claim = { text: "未归因耗时为96ms。", evidence: [] };
  expect(
    presentationErrors(
      { ...empty, facts: [claim] },
      scope,
      new Map([[claim, ["未归因耗时=96ms"]]]),
    ),
  ).toEqual([]);
  expect(
    presentationErrors(
      { ...empty, facts: [claim] },
      scope,
      new Map([[claim, ["未归因耗时=50ms"]]]),
    ),
  ).toContain("TIMING_RESIDUAL_WITHOUT_EVIDENCE");
});

test("safe JSON diagnostics never echo untrusted response text", () => {
  try {
    parseReportJson("secret-do-not-echo");
    throw Error("expected rejection");
  } catch (e) {
    expect(String(e)).toContain("JSON_SYNTAX");
    expect(String(e)).not.toContain("secret-do-not-echo");
  }
});
test("a negative clause cannot hide a preceding residual assertion", async () => {
  const scope = (await load()).cases[1].scope;
  expect(
    presentationErrors(
      {
        ...empty,
        hypotheses: [
          { text: "剩余耗时为96ms，不能把差值当作未归因耗时。", evidence: [] },
        ],
      },
      scope,
    ),
  ).toContain("TIMING_RESIDUAL_WITHOUT_EVIDENCE");
});
test("explicit assignments never use natural environment/version parsing", async () => {
  const scope = (await load()).cases[1].scope;
  expect(
    presentationErrors(
      { ...empty, conflicts: ["当前验收环境 = acceptance。"] },
      scope,
    ),
  ).toEqual([]);
  expect(
    presentationErrors(
      { ...empty, conflicts: ["当前验收环境 = pilot-v103。"] },
      scope,
    ),
  ).toContain("SCOPE_ENVIRONMENT_MISMATCH");
});
test("residual value and polarity stay bound to the actual cited observation", async () => {
  const scope = (await load()).cases[1].scope;
  const check = (text: string, line: string) => {
    const claim = { text, evidence: [] };
    return presentationErrors(
      { ...empty, facts: [claim] },
      scope,
      new Map([[claim, [line]]]),
    );
  };
  expect(check("剩余耗时为96ms但不能把差值当作未归因耗时。", "")).toContain(
    "TIMING_RESIDUAL_WITHOUT_EVIDENCE",
  );
  expect(check("相较记录的96ms剩余耗时为200ms。", "剩余耗时=96ms")).toContain(
    "TIMING_RESIDUAL_WITHOUT_EVIDENCE",
  );
  expect(check("剩余耗时为96ms。", "不能确认剩余耗时为96ms")).toContain(
    "TIMING_RESIDUAL_WITHOUT_EVIDENCE",
  );
  expect(check("不能确认剩余耗时为96ms。", "")).toEqual([]);
});
