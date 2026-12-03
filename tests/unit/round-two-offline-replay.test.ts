import { test, expect } from "vitest";
import { readFile } from "node:fs/promises";
import { mergeWorkerReports } from "../../packages/investigation/src/report/quality";
import {
  buildReviewSources,
  decodeCompactReview,
} from "../../packages/investigation/src/report/compact-review";
import { validateGeneratedReport } from "../../packages/investigation/src/report/presentation";
const load = async (path: string) => JSON.parse(await readFile(path, "utf8"));
test("real worker gaps and conflicts retain role ownership after replay", async () => {
  const fixtures = await load(
    "tests/fixtures/real-output-replay/round-two-workers.json",
  );
  for (const c of fixtures) {
    const merged = mergeWorkerReports(c.workers);
    expect(merged.conflicts).toEqual([]);
    for (const worker of c.workers) {
      const note = merged.localNotes!.find((n) => n.role === worker.role)!;
      expect(note.conflicts).toEqual(worker.report.conflicts);
      expect(note.missing).toEqual(worker.report.missing);
      expect(note.materials).toEqual(worker.materials);
    }
    expect(merged.facts.length).toBe(
      c.workers.reduce((n: number, w: any) => n + w.report.facts.length, 0),
    );
  }
});
test("saved compactable reviews use exact source IDs with a smaller response envelope, not a new model result", async () => {
  const before = await load(
    "tests/fixtures/report-replay/team-real-pilot-r2-20261113-results.json",
  );
  const originals = (
    await load("tests/fixtures/report-replay/team-real-pilot-20261113-cases.json")
  ).cases;
  for (const saved of before.cases.filter(
    (c: any) => c.report.inquiry.state === "reviewed",
  )) {
    const original = originals.find(
      (c: any) => c.version === saved.caseVersion,
    );
    const refs = saved.report.facts.flatMap((c: any) => c.evidence);
    const materials = original.materials.map((m: any) => {
      const ref = refs.find((r: any) => r.hash === m.sha256);
      return {
        ...m,
        id: ref.materialId,
        ref: { ...ref, startLine: 1, endLine: m.content.split("\n").length },
        preview: m.content,
      };
    });
    const store = {
      get: async (id: string) => ({
        ...materials.find((m: any) => m.id === id),
        scope: saved.scope,
        revision: 1,
        hash: materials.find((m: any) => m.id === id).sha256,
      }),
      readEvidence: async (ref: any) => {
        const m = materials.find((m: any) => m.id === ref.materialId);
        if (!m || m.sha256 !== ref.hash) throw Error("Invalid source");
        return m.content
          .split("\n")
          .slice(ref.startLine - 1, ref.endLine)
          .join("\n");
      },
    } as any;
    const { sources } = await buildReviewSources(
      {
        id: saved.id,
        scope: saved.scope,
        materials,
        reviewTargets: saved.report.inquiry.targets,
      },
      store,
    );
    // A deterministic protocol fixture, not an assertion that the model produces it.
    const compact = {
      reviews: saved.report.hypothesisReviews.map((r: any) => ({
        targetId: r.targetId,
        verdict: "unresolved",
        evidence: ["support", "against", "context", "limitations"]
          .flatMap((k) => (r[k] ?? []).map((q: any) => ({ q, k })))
          .filter(({ q }: any) =>
            sources.some(
              (s) =>
                s.ref.materialId === q.ref.materialId && s.quote === q.quote,
            ),
          )
          .slice(0, 1)
          .map(({ q, k }: any) => ({
            sourceId: sources.find(
              (s) =>
                s.ref.materialId === q.ref.materialId && s.quote === q.quote,
            )!.id,
            relation:
              k === "support"
                ? "supports"
                : k === "against"
                  ? "contradicts"
                  : k === "limitations"
                    ? "gap"
                    : "context",
            reason: "离线结构回放，原关系声明仍需核实。",
          })),
        nextCheck: "核对原始材料与运行证据，不预设根因。",
      })),
    };
    const decoded = decodeCompactReview(
      compact,
      saved.report.inquiry.targets,
      sources,
    );
    expect(
      (
        await validateGeneratedReport(
          decoded,
          saved.scope,
          store,
          materials.map((m: any) => m.id),
          true,
        )
      ).valid,
    ).toBe(true);
    expect(JSON.stringify(compact).length).toBeLessThan(
      JSON.stringify(saved.report.hypothesisReviews).length / 2,
    );
    expect(decoded.conflicts).toEqual([]);
    expect(decoded.hypothesisReviews).toHaveLength(
      saved.report.inquiry.targets.length,
    );
  }
});

test("the actual truncated reply is rejected; prior worker results are retained instead of repaired by guessing", async () => {
  const { parseReportJson } = await import(
    "../../packages/investigation/src/report/json"
  );
  const { attachInquiry, reviewTargets } = await import(
    "../../packages/investigation/src/report/inquiry"
  );
  const text = await readFile(
    "tests/fixtures/real-output-replay/round-two-truncated-review.txt",
    "utf8",
  );
  expect(() => parseReportJson(text)).toThrow();
  const workers = (
    await load("tests/fixtures/real-output-replay/round-two-workers.json")
  )[0].workers;
  const merged = mergeWorkerReports(workers);
  const selection = reviewTargets(workers);
  const report = attachInquiry(
    merged,
    "原问题",
    1,
    selection.targets,
    selection.omitted,
  );
  expect(report.inquiry?.state).toBe("incomplete");
  expect(report.facts).toEqual(merged.facts);
  expect(report.localNotes).toEqual(merged.localNotes);
});
