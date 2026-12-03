import { test, expect } from "vitest";
import { readFile } from "node:fs/promises";
import { renderTaskBrief } from "../../packages/investigation/src/tasks/brief";
import { reportStructureErrors } from "../../packages/investigation/src/report/contract";
import { reviewRelationErrors } from "../../packages/investigation/src/report/relations";
import { presentationErrors } from "../../packages/investigation/src/report/presentation";
const load = async () =>
  JSON.parse(
    await readFile(
      "tests/fixtures/report-replay/team-real-pilot-r6-20261115-results.json",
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
test("worker gets only five report fields and no coordinator instructions", async () => {
  const input = (await load()).cases[0].outputs.find(
    (o: any) => o.input.role === "code",
  ).input;
  const brief = renderTaskBrief(input),
    schema = JSON.parse(
      brief.split("\nOUTPUT_SCHEMA=")[1].split("\nINVESTIGATION_INPUT=")[0],
    );
  expect(Object.keys(schema.properties)).toEqual([
    "facts",
    "hypotheses",
    "conflicts",
    "missing",
    "nextChecks",
  ]);
  expect(schema.additionalProperties).toBe(false);
  expect(brief).not.toContain("targetId使用给定ID");
  expect(
    JSON.parse(brief.split("\nINVESTIGATION_INPUT=")[1]).workerContract,
  ).toBe("worker-v1");
});
test("real redundant worker self-review is rejected explicitly without silently removing it", async () => {
  const c = (await load()).cases[0],
    o = c.outputs.find((o: any) => o.input.role === "code"),
    r = JSON.parse(o.replies.find((r: any) => r.finish.includes("stop")).text),
    before = JSON.stringify(r);
  expect(reportStructureErrors(r, "worker").join(" ")).toMatch(
    /hypothesisReviews.*worker/,
  );
  expect(JSON.stringify(r)).toBe(before);
  const { hypothesisReviews, ...valid } = r;
  expect(reportStructureErrors(valid, "worker")).toEqual([]);
  // Old stored shape is still readable; removing self-review here is a test counterfactual, not an output rewrite.
  expect(reportStructureErrors(r)).toEqual([]);
});
test("actual relation errors identify exact entries and allowed destinations", async () => {
  const c = (await load()).cases[0],
    o = c.outputs.find((o: any) => o.input.role === "code"),
    r = JSON.parse(
      o.replies.filter((r: any) => r.finish.includes("stop")).at(-1).text,
    );
  const errors = reviewRelationErrors(r, true).join(" ");
  expect(errors).toMatch(/\/hypothesisReviews\/0\/support\/0\/sourceKind/);
  expect(errors).toMatch(/\/hypothesisReviews\/0\/limitations\/1\/sourceKind/);
  expect(errors).toContain("context");
  expect(errors).toContain("observation");
  expect(errors).not.toContain("connection-pool-wait-priority");
});
test("real unbound English quotation stays rejected with exact field and Chinese paraphrase guidance", async () => {
  const c = (await load()).cases[1],
    o = c.outputs.find((o: any) => o.input.role === "code");
  for (const reply of o.replies.filter((r: any) => r.finish.includes("stop"))) {
    const r = JSON.parse(reply.text);
    const errors = presentationErrors(
      { ...empty, conflicts: r.conflicts },
      c.scope,
    );
    expect(errors).toContain("NON_CHINESE_PROSE");
    expect(errors.join(" ")).toContain("/conflicts/0");
    expect(errors.join(" ")).toContain("中文转述");
    expect(errors.join(" ")).not.toContain("database may be slow");
  }
  expect(
    presentationErrors(
      {
        ...empty,
        conflicts: ["注释提出数据库可能慢的假设，但尚无计时证据验证。"],
      },
      c.scope,
    ),
  ).toEqual([]);
});
test("diagnostic paths cannot be supplied by model fields", async () => {
  const scope = (await load()).cases[1].scope;
  const claim = {
    text: "This sentence is not Chinese.",
    evidence: [],
    path: "untrusted-path-do-not-echo",
  };
  const errors = presentationErrors({ ...empty, facts: [claim] }, scope).join(
    " ",
  );
  expect(errors).toContain("/facts/0/text");
  expect(errors).not.toContain("untrusted-path-do-not-echo");
});
test.each(["constructor", "toString", "__proto__"])(
  "worker rejects inherited-name extra field %s",
  (key) => {
    const report = JSON.parse(
      JSON.stringify(empty).slice(0, -1) + ',"' + key + '":{}}',
    );
    expect(reportStructureErrors(report, "worker").join(" ")).toContain(
      "额外字段",
    );
  },
);
