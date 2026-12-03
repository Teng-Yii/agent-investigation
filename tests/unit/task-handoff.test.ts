import { test, expect } from "vitest";
import {
  REPORT_SCHEMA,
  reportStructureErrors,
} from "../../packages/investigation/src/report/contract";
import { renderTaskBrief } from "../../packages/investigation/src/tasks/brief";
const input = {
  id: "fixture",
  question: "检查连接等待",
  role: "log" as const,
  scope: {
    project: "fixture-service",
    environment: "synthetic",
    version: "v42",
    timeStart: "2026-11-12T00:00:00Z",
    timeEnd: "2026-11-12T01:00:00Z",
    revision: 3,
  },
  materials: [
    {
      id: "source-1",
      name: "long.log",
      kind: "log" as const,
      ref: {
        materialId: "source-1",
        revision: 2,
        hash: "bound-hash",
        startLine: 1,
        endLine: 200,
      },
      lineCount: 211,
      previewTruncated: true,
      preview: "合成日志片段",
    },
  ],
};
test("output schema unambiguously distinguishes conflict strings from evidence claims", () => {
  expect(REPORT_SCHEMA.properties.conflicts.items.type).toBe("string");
  expect(REPORT_SCHEMA.properties.facts.items.type).toBe("object");
  const errors = reportStructureErrors({
    facts: [],
    hypotheses: [],
    conflicts: [{ text: "冲突", evidence: [] }],
    missing: ["缺证据"],
    nextChecks: [],
  });
  expect(
    errors.some((e) => e.includes("/conflicts/0") && e.includes("string")),
  ).toBe(true);
  expect(errors.join("")).not.toContain("冲突");
});
test("isolated task brief includes goal, bindings, explicit schema and stopping rules", () => {
  const prompt = renderTaskBrief(JSON.parse(JSON.stringify(input)));
  expect(prompt).toContain("检查连接等待");
  expect(prompt).toContain("fixture-service");
  expect(prompt).toContain("bound-hash");
  expect(prompt).toContain("全文行数");
  expect(prompt).toContain("不是全文上限");
  expect(prompt).toContain("OUTPUT_SCHEMA=");
  expect(prompt).toContain("停止");
  const decoded = JSON.parse(
    prompt.slice(
      prompt.indexOf("INVESTIGATION_INPUT=") + "INVESTIGATION_INPUT=".length,
    ),
  );
  expect(decoded.scope.revision).toBe(3);
  expect(decoded.materials[0].lineCount).toBe(211);
  expect(decoded.materials[0].ref.endLine).toBe(200);
});
test("field feedback distinguishes missing fields and invalid evidence shape", () => {
  const e = reportStructureErrors({
    facts: [{ text: "观察", evidence: [] }],
    hypotheses: [],
    conflicts: [],
    missing: [],
  });
  expect(e.some((x) => x.includes("/facts/0/evidence"))).toBe(true);
  expect(e.some((x) => x.includes("/nextChecks"))).toBe(true);
});

test("coordinator handoff binds compact schema and premise semantics without a full report response", () => {
  const ref = { ...input.materials[0].ref, endLine: 1 };
  const prompt = renderTaskBrief({
    ...input,
    role: "coordinator",
    reviewTargets: [
      { id: "h_log_1", role: "log", text: "候选", evidence: [ref] },
    ],
    reviewSources: [
      { id: "s1", ref, quote: "合成日志片段", materialName: "long.log" },
    ],
  });
  const schema = JSON.parse(
    prompt.split("\nOUTPUT_SCHEMA=")[1].split("\nINVESTIGATION_INPUT=")[0],
  );
  expect(schema.required).toEqual(["reviews"]);
  expect(schema.$defs.review.properties.evidence.maxItems).toBe(2);
  expect(prompt).toContain("premise");
  expect(prompt).toContain("停止");
  const decoded = JSON.parse(prompt.split("\nINVESTIGATION_INPUT=")[1]);
  expect(decoded.reviewContract).toBe("compact-v2");
  expect(decoded.reviewSources[0].ref).toEqual(ref);
});
