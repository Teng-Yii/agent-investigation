import { test, expect } from "vitest";
import { readFile } from "node:fs/promises";
import {
  validateGeneratedReport,
  presentationErrors,
} from "../../packages/investigation/src/report/presentation";
import { renderTaskBrief } from "../../packages/investigation/src/tasks/brief";
const load = async (path: string) => JSON.parse(await readFile(path, "utf8"));
async function realDiagnostic() {
  const result = await load(
    "tests/fixtures/report-replay/team-real-pilot-r3-20261114-results.json",
  );
  const item = result.case2LanguageDiagnostic[0].value;
  const scope = result.cases[1].scope;
  const source = (
    await load("tests/fixtures/report-replay/team-real-pilot-20261113-cases.json")
  ).cases[1].materials[0];
  const ref = item.evidence[0];
  const store = {
    get: async (id: string) => {
      expect(id).toBe(ref.materialId);
      return { id, kind: "code", scope, hash: source.sha256, revision: 1 };
    },
    readEvidence: async (r: any) => {
      expect(r.hash).toBe(source.sha256);
      return source.content
        .split("\n")
        .slice(r.startLine - 1, r.endLine)
        .join("\n");
    },
  } as any;
  return { item, scope, ref, store };
}
test("actual Chinese hypothesis with a cited corner-quoted English phrase passes unchanged", async () => {
  const { item, scope, ref, store } = await realDiagnostic();
  const report = {
    facts: [],
    hypotheses: [item],
    conflicts: [],
    missing: [],
    nextChecks: [],
  };
  expect(
    await validateGeneratedReport(report, scope, store, [ref.materialId]),
  ).toEqual({ valid: true, issues: [], errors: [] });
  expect(item.text).toContain("「database may be slow」");
});
test.each([
  ["「", "」"],
  ["『", "』"],
  ['"', '"'],
  ["“", "”"],
  ["'", "'"],
  ["‘", "’"],
])(
  "quote exemption needs this claims own source: %s%s",
  async (open, close) => {
    const { item, scope, ref, store } = await realDiagnostic();
    const verified = {
      ...item,
      text: `注释中${open}database may be slow${close}只是猜测，需核查。`,
    };
    expect(
      (
        await validateGeneratedReport(
          {
            facts: [verified],
            hypotheses: [],
            conflicts: [],
            missing: [],
            nextChecks: [],
          },
          scope,
          store,
          [ref.materialId],
        )
      ).valid,
    ).toBe(true);
    const fabricated = {
      ...verified,
      text: `结论${open}The database is definitely broken now${close}。`,
    };
    expect(
      (
        await validateGeneratedReport(
          {
            facts: [fabricated],
            hypotheses: [],
            conflicts: [],
            missing: [],
            nextChecks: [],
          },
          scope,
          store,
          [ref.materialId],
        )
      ).errors,
    ).toContain("NON_CHINESE_PROSE");
  },
);
test("verified quotes do not exempt surrounding foreign prose or a wrong scope assertion", async () => {
  const { item, scope, ref, store } = await realDiagnostic();
  const text =
    "This proves the database failure，注释「database may be slow」。";
  expect(
    (
      await validateGeneratedReport(
        {
          facts: [{ ...item, text }],
          hypotheses: [],
          conflicts: [],
          missing: [],
          nextChecks: [],
        },
        scope,
        store,
        [ref.materialId],
      )
    ).errors,
  ).toContain("NON_CHINESE_PROSE");
  const claim = { text: "当前环境为「production」。", evidence: [ref] };
  expect(
    presentationErrors(
      {
        facts: [claim],
        hypotheses: [],
        conflicts: [],
        missing: [],
        nextChecks: [],
      },
      scope,
      new Map([[claim, ["production"]]]),
    ),
  ).toContain("SCOPE_ENVIRONMENT_MISMATCH");
});
test("real coordinator input keeps all available evidence but does not promote role-local requests", async () => {
  const input = await load(
    "tests/fixtures/real-output-replay/round-three-coordinator-input.json",
  );
  const original = structuredClone(input);
  expect(
    input.priorReports.some((r: any) =>
      r.localNotes?.some((n: any) => n.missing.length),
    ),
  ).toBe(true);
  const prompt = renderTaskBrief(input);
  const sent = JSON.parse(prompt.split("\nINVESTIGATION_INPUT=")[1]);
  for (let i = 0; i < input.priorReports.length; i++) {
    expect(sent.priorReports[i].facts).toEqual(original.priorReports[i].facts);
    expect(sent.priorReports[i].hypotheses).toEqual(
      original.priorReports[i].hypotheses,
    );
    expect(sent.priorReports[i].missing).toEqual([]);
    expect(sent.priorReports[i].nextChecks).toEqual([]);
    for (let j = 0; j < (sent.priorReports[i].localNotes ?? []).length; j++) {
      expect(sent.priorReports[i].localNotes[j].missing).toEqual([]);
      expect(sent.priorReports[i].localNotes[j].nextChecks).toEqual([]);
      expect(sent.priorReports[i].localNotes[j].conflicts).toEqual(
        original.priorReports[i].localNotes[j].conflicts,
      );
    }
  }
  expect(sent.openQuestions).toBeUndefined();
  expect(sent.workingObservations).toBeUndefined();
  expect(sent.reviewSources).toEqual(original.reviewSources);
  expect(sent.reviewTargets).toEqual(original.reviewTargets);
  expect(sent.materials).toEqual(original.materials);
  expect(input).toEqual(original);
  expect(prompt).toContain("先核对全部reviewSources");
  expect(prompt).toContain("不要把角色局部");
});

test("prompt budget uses the same compact projection rather than charging for omitted requests", async () => {
  const { compactReviewInput } = await import(
    "../../packages/investigation/src/report/compact-review"
  );
  const input = await load(
    "tests/fixtures/real-output-replay/round-three-coordinator-input.json",
  );
  const projected = compactReviewInput(input);
  const sent = JSON.parse(
    renderTaskBrief(input).split("\nINVESTIGATION_INPUT=")[1],
  );
  expect(JSON.parse(JSON.stringify(projected))).toEqual(sent);
  expect(JSON.stringify(projected).length).toBeLessThan(
    JSON.stringify(input).length,
  );
  expect(JSON.stringify(projected)).toContain("pool_wait_ms=1800");
});

test.each(["production eu", "2026-11-13 02:00:00"])(
  "a cited multiword value cannot hide a current-scope assignment: %s",
  async (value) => {
    const { scope, ref } = await realDiagnostic();
    const field = value.startsWith("production") ? "环境" : "开始时间";
    const claim = { text: `当前${field}为「${value}」。`, evidence: [ref] };
    const errors = presentationErrors(
      {
        facts: [claim],
        hypotheses: [],
        conflicts: [],
        missing: [],
        nextChecks: [],
      },
      scope,
      new Map([[claim, [value]]]),
    );
    expect(errors).toContain(
      field === "环境"
        ? "SCOPE_ENVIRONMENT_MISMATCH"
        : "SCOPE_TIMESTART_MISMATCH",
    );
    const source = `当前${field}为 ${value}`;
    const quoted = {
      text: `日志原文「${source}」，仍需核查来源。`,
      evidence: [ref],
    };
    expect(
      presentationErrors(
        {
          facts: [quoted],
          hypotheses: [],
          conflicts: [],
          missing: [],
          nextChecks: [],
        },
        scope,
        new Map([[quoted, [source]]]),
      ),
    ).toEqual([]);
  },
);

test("review relation reasons use only their own cited source for language exemption", async () => {
  const { scope, ref, store } = await realDiagnostic();
  const report = {
    facts: [],
    hypotheses: [],
    conflicts: [],
    missing: [],
    nextChecks: [],
    hypothesisReviews: [
      {
        targetId: "h1",
        verdict: "unresolved" as const,
        support: [],
        against: [],
        context: [
          {
            ref,
            quote: "database may be slow",
            sourceKind: "hypothesis" as const,
            reason: "引文「database may be slow」只是猜测，不是观测。",
          },
        ],
        nextCheck: "核对计时证据",
      },
    ],
  };
  expect(
    (
      await validateGeneratedReport(
        report,
        scope,
        store,
        [ref.materialId],
        true,
      )
    ).valid,
  ).toBe(true);
  report.hypothesisReviews[0].context[0].reason =
    "结论「The database is definitely broken now」需核对。";
  expect(
    (
      await validateGeneratedReport(
        report,
        scope,
        store,
        [ref.materialId],
        true,
      )
    ).errors,
  ).toContain("NON_CHINESE_PROSE");
});

test("the entire previously rejected code report passes offline without changing its text", async () => {
  const { parseReportJson } = await import(
    "../../packages/investigation/src/report/json"
  );
  const { scope, ref, store } = await realDiagnostic();
  const raw = await readFile(
    "tests/fixtures/real-output-replay/round-three-code-report.txt",
    "utf8",
  );
  expect(
    await validateGeneratedReport(parseReportJson(raw), scope, store, [
      ref.materialId,
    ]),
  ).toEqual({ valid: true, issues: [], errors: [] });
});

test("a claim cannot borrow another claims cited English phrase", async () => {
  const { item, scope, ref, store } = await realDiagnostic();
  const original = { ...item, text: "注释「database may be slow」需验证。" };
  const unrelated = {
    ...original,
    evidence: [{ ...ref, startLine: 3, endLine: 3 }],
  };
  const report = {
    facts: [original, unrelated],
    hypotheses: [],
    conflicts: [],
    missing: [],
    nextChecks: [],
  };
  expect(
    (await validateGeneratedReport(report, scope, store, [ref.materialId]))
      .errors,
  ).toContain("NON_CHINESE_PROSE");
});

test("verified quote matching is generic for English words containing n and never spans uncited lines", async () => {
  const { item, scope, ref } = await realDiagnostic();
  const literal = "connection pool may be exhausted";
  const store = {
    get: async () => ({ scope, kind: "code" }),
    readEvidence: async () => `// hypothesis: ${literal}`,
  } as any;
  const report = {
    facts: [{ ...item, text: `注释「${literal}」仍需验证。` }],
    hypotheses: [],
    conflicts: [],
    missing: [],
    nextChecks: [],
  };
  expect(
    (await validateGeneratedReport(report, scope, store, [ref.materialId]))
      .valid,
  ).toBe(true);
  report.facts[0].text = "注释「connection pool\nmay be exhausted」仍需验证。";
  expect(
    (await validateGeneratedReport(report, scope, store, [ref.materialId]))
      .errors,
  ).toContain("NON_CHINESE_PROSE");
});

test("code formatting cannot hide a multiword current-scope value", async () => {
  const { scope, ref } = await realDiagnostic();
  const claim = { text: "当前环境为 `production eu`。", evidence: [ref] };
  expect(
    presentationErrors(
      {
        facts: [claim],
        hypotheses: [],
        conflicts: [],
        missing: [],
        nextChecks: [],
      },
      scope,
      new Map([[claim, ["production eu"]]]),
    ),
  ).toContain("SCOPE_ENVIRONMENT_MISMATCH");
});
