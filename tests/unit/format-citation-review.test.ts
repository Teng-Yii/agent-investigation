import { test, expect } from "vitest";
import { readFile } from "node:fs/promises";
import {
  formatCoverageErrors,
  draftEvidenceDiagnostics,
  intactFormatSources,
  numberedSources,
} from "../../packages/investigation/src/report/format-review";
import { parseReportJson } from "../../packages/investigation/src/report/json";
import type {
  Material,
  InvestigationInput,
} from "../../packages/investigation/src/investigation/types";

test("the exact saved format correction loses identifying lines even though it parses as JSON", async () => {
  const f = JSON.parse(
    await readFile(
      "tests/fixtures/citation-review/web-continuation-format.json",
      "utf8",
    ),
  );
  expect(() => parseReportJson(f.markdown)).toThrow("JSON_SYNTAX");
  const sources = f.materials.map((m: Material) => ({
    ...m,
    lines: Object.fromEntries(m.content.split("\n").map((v, i) => [i + 1, v])),
  }));
  expect(intactFormatSources(sources)).toBe(true);
  const paths = formatCoverageErrors(f.review, sources).map(
    (e) => e.split(":")[0],
  );
  expect(paths).toEqual([
    "/facts/0/evidence",
    "/facts/2/evidence",
    "/facts/4/evidence",
    "/hypotheses/0/evidence",
    "/hypotheses/1/evidence",
    "/hypotheses/2/evidence",
  ]);
  // Both request IDs and field names are visible, but the second record's values are not.
  const comparison = structuredClone(f.review.facts[2]);
  comparison.evidence[0].startLine = 9;
  comparison.evidence[0].endLine = 19;
  expect(
    formatCoverageErrors(
      { ...f.review, facts: [comparison], hypotheses: [] },
      sources,
    ),
  ).toHaveLength(1);
  sources[0].lines["9"] = "changed line";
  expect(intactFormatSources(sources)).toBe(false);
});
test("numbered material preparation respects scope, revision and excerpt limits", async () => {
  const scope = {
    project: "fixture",
    environment: "acceptance",
    version: "fixture-v1",
    timeStart: "2026-11-18T00:00:00Z",
    timeEnd: "2026-11-18T00:01:00Z",
    revision: 1,
  };
  const m: Material = {
    id: "fixture",
    kind: "document",
    name: "file",
    content: "data",
    deleted: false,
    revision: 1,
    hash: "h",
    scope,
  };
  const input: InvestigationInput = {
    id: "run",
    scope,
    materials: [
      {
        id: m.id,
        name: m.name,
        preview: "",
        ref: {
          materialId: m.id,
          revision: 1,
          hash: "h",
          startLine: 1,
          endLine: 1,
        },
      },
    ],
  };
  for (const changed of [
    { ...m, revision: 2 },
    { ...m, scope: { ...scope, environment: "elsewhere" } },
    { ...m, deleted: true },
  ])
    await expect(numberedSources(input, async () => changed)).rejects.toThrow(
      "binding changed",
    );
  for (const content of ["s".repeat(20001), "line\n".repeat(200)])
    expect(
      await numberedSources(input, async () => ({ ...m, content })),
    ).toBeUndefined();
});

test("repair hints distinguish a unique misplaced quote from ambiguous matches and unselected materials", () => {
  const lines = {
    "1": "same quote",
    "2": "some context",
    "3": "same quote",
    "4": "unique quote",
  };
  const source = { id: "m", hash: "h", revision: 1, lines };
  const ref = {
    materialId: "m",
    hash: "h",
    revision: 1,
    startLine: 2,
    endLine: 2,
  };
  const quote = (quote: string, materialId = "m") => ({
    ref: { ...ref, materialId },
    quote,
    sourceKind: "observation",
    reason: "被引用的原文",
  });
  const draft = {
    hypotheses: [{ text: "", evidence: [] }],
    hypothesisReviews: [
      {
        targetId: "target",
        verdict: "unresolved",
        support: [
          quote("same quote"),
          quote("unique quote"),
          quote("unique quote", "unselected"),
        ],
        against: [],
        nextCheck: "核对原文",
      },
    ],
  };
  const diagnostics = draftEvidenceDiagnostics(draft, [source]);
  expect(
    diagnostics.filter((i) => i.startsWith("/hypothesisReviews/0/support/0/")),
  ).toEqual(["/hypothesisReviews/0/support/0/quote: 引文未完整落在所引行段"]);
  expect(
    diagnostics.find((i) => i.startsWith("/hypothesisReviews/0/support/1/")),
  ).toContain("4–4");
  expect(
    diagnostics.filter((i) => i.startsWith("/hypothesisReviews/0/support/2/")),
  ).toEqual([
    "/hypothesisReviews/0/support/2/ref: 引用未绑定本核引包中的材料版本",
  ]);
  expect(ref).toEqual({
    materialId: "m",
    hash: "h",
    revision: 1,
    startLine: 2,
    endLine: 2,
  });
});
