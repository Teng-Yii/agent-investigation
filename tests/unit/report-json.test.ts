import { test, expect } from "vitest";
import { parseReportJson } from "../../packages/investigation/src/report/json";
const report = {
  facts: [],
  hypotheses: [],
  conflicts: [],
  missing: ["缺少材料"],
  nextChecks: [],
};
test.each([
  JSON.stringify(report),
  "\n```json\n" + JSON.stringify(report) + "\n```\n",
  "```\r\n" + JSON.stringify(report) + "\r\n```",
])("accepts one whole report JSON with optional fence", (text) => {
  expect(parseReportJson(text)).toEqual(report);
});
test.each([
  "说明\n```json\n{}\n```",
  "```json\n{}\n```\n说明",
  "```json\n{}\n```\n```json\n{}\n```",
  "```javascript\n{}\n```",
  "```json\n{}",
  "{} {}",
  "```json\n{broken}\n```",
])("refuses ambiguous or malformed content: %s", (text) => {
  expect(() => parseReportJson(text)).toThrow();
});

test("saved real fenced output passes existing source and presentation validation offline", async () => {
  const { readFile } = await import("node:fs/promises");
  const { createHash } = await import("node:crypto");
  const { validateGeneratedReport } = await import(
    "../../packages/investigation/src/report/presentation"
  );
  const raw = await readFile(
    "tests/fixtures/real-output-replay/fenced-code-report.txt",
    "utf8",
  );
  expect(() => JSON.parse(raw)).toThrow();
  const result = JSON.parse(
    await readFile(
      "tests/fixtures/report-replay/team-real-pilot-20261113-results.json",
      "utf8",
    ),
  ).cases[0];
  const source = JSON.parse(
    await readFile("tests/fixtures/report-replay/team-real-pilot-20261113-cases.json", "utf8"),
  ).cases[0].materials[0];
  const parsed = parseReportJson(raw) as any;
  const ref = parsed.facts[0].evidence[0];
  expect(createHash("sha256").update(source.content).digest("hex")).toBe(
    ref.hash,
  );
  const material = {
    id: ref.materialId,
    hash: ref.hash,
    revision: 1,
    scope: result.scope,
    kind: "code",
    content: source.content,
  };
  const store = {
    get: async (id: string) => {
      expect(id).toBe(material.id);
      return material;
    },
    readEvidence: async (r: any) => {
      expect(r.hash).toBe(material.hash);
      return material.content
        .split("\n")
        .slice(r.startLine - 1, r.endLine)
        .join("\n");
    },
  } as any;
  expect(
    await validateGeneratedReport(parsed, result.scope, store, [
      ref.materialId,
    ]),
  ).toEqual({ valid: true, issues: [], errors: [] });
});
