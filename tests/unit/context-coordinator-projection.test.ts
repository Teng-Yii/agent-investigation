import { readFile } from "node:fs/promises";
import { expect, test } from "vitest";
import type { Pool } from "pg";
import { InvestigationContext } from "../../packages/investigation/src/context/policy";
import { MaterialStore } from "../../packages/investigation/src/materials/store";
import { mergeWorkerReports } from "../../packages/investigation/src/report/quality";
import type { InvestigationInput } from "../../packages/investigation/src/investigation/types";

async function savedContext() {
  const saved = JSON.parse(
    await readFile("tests/fixtures/coordinator-pilot-context.json", "utf8"),
  );
  // Only the database boundary is replaced. Material validation, report validation,
  // worker merging and prepareInput all run their production implementations.
  const pool = {
    async query(sql: string, args: unknown[]) {
      if (!sql.startsWith("SELECT ")) throw new Error("Fixture is read-only");
      if (
        sql.includes("FROM investigations WHERE id=$1") &&
        args[0] === saved.inv.id
      )
        return { rows: [saved.inv] };
      if (sql.includes("FROM materials WHERE id=$1"))
        return { rows: saved.materials.filter((m: any) => m.id === args[0]) };
      if (
        sql.includes("FROM task_artifacts") &&
        args[0] === saved.inv.id &&
        args[1] === saved.inv.scope.revision
      )
        return { rows: saved.artifacts };
      if (sql.includes("FROM memory_observations") && args[0] === saved.inv.id)
        return { rows: [] };
      throw new Error("Unexpected fixture query: " + sql);
    },
  } as unknown as Pool;
  const input: InvestigationInput = {
    id: saved.inv.id,
    question: saved.inv.question,
    scope: saved.inv.scope,
    role: "coordinator",
    memoryEnabled: false,
    materials: saved.materials.map((m: any) => ({
      id: m.id,
      name: m.name,
      kind: m.kind,
      preview: m.content,
      ref: {
        materialId: m.id,
        revision: m.revision,
        hash: m.hash,
        startLine: 1,
        endLine: m.content.split("\n").length,
      },
    })),
    reviewTargets: saved.reviewTargets,
    priorReports: saved.artifacts.map((a: any) =>
      mergeWorkerReports([
        {
          role: a.role,
          materials: saved.materials
            .filter((m: any) => m.kind === a.role)
            .map((m: any) => m.name),
          report: a.payload.report,
        },
      ]),
    ),
  };
  return {
    input,
    context: new InvestigationContext(pool, new MaterialStore(pool), input.id),
  };
}
const policy = {
  mode: "native" as const,
  maxInputTokens: 16000,
  protectedEvidenceIds: [],
};

test("saved pilot coordinator fits its unchanged budget and preserves targets and dissent", async () => {
  const { input, context } = await savedContext();
  const original = structuredClone(input);
  const view = await context.prepareInput(input, policy);
  expect(view.estimatedTokens).toBeLessThanOrEqual(16000);
  expect(view.input.question).toBe(original.question);
  expect(view.input.scope).toEqual(original.scope);
  expect(view.input.reviewTargets).toEqual(original.reviewTargets);
  expect(input).toEqual(original);
  for (const [i, report] of original.priorReports!.entries()) {
    expect(view.input.priorReports![i].conflicts).toEqual(report.conflicts);
    expect(view.input.priorReports![i].localNotes).toEqual(report.localNotes);
    expect(view.input.priorReports![i].facts).toEqual(report.facts);
    expect(view.input.priorReports![i].nextChecks).toEqual(report.nextChecks);
  }
  const serialized = JSON.stringify(view.input) + view.protectedText;
  for (const target of original.reviewTargets!)
    expect(
      serialized.split(JSON.stringify(target.text).slice(1, -1)),
    ).toHaveLength(2);
  expect(view.input.priorReports!.flatMap((r) => r.hypotheses)).toHaveLength(0);
  expect(view.input.openQuestions).toEqual([]); // all nine gaps remain in role-local notes
  expect(view.omittedPreviewIds).toEqual([]);
});

test("projection retains non-target claims, changed refs, annotated claims and independent gaps", async () => {
  const { input, context } = await savedContext();
  const report = input.priorReports![0];
  const exact = report.hypotheses[0];
  report.hypotheses.push({
    ...structuredClone(exact),
    evidence: [{ ...exact.evidence[0], endLine: 2 }],
  });
  report.hypotheses.push({
    ...structuredClone(exact),
    reviewNote: "尚未采用，需核查注释边界",
  });
  report.hypotheses.push({
    text: "非目标但需要保留的待核实判断",
    evidence: exact.evidence,
  });
  report.localNotes = [];
  const view = await context.prepareInput(input, policy);
  expect(view.input.priorReports![0].hypotheses).toEqual(
    report.hypotheses.slice(-3),
  );
  expect(view.input.openQuestions!.length).toBe(5); // code gaps are no longer represented in localNotes
});

test("oversized original targets fail rather than being truncated or silently discarded", async () => {
  const { input, context } = await savedContext();
  input.reviewTargets![0].text = "必须完整保留的用户目标".repeat(2000);
  const original = structuredClone(input);
  await expect(context.prepareInput(input, policy)).rejects.toThrow(
    "Context budget cannot fit protected goals and evidence",
  );
  expect(input).toEqual(original);
});

test("worker context still protects full gaps and goals without coordinator projection", async () => {
  const { input, context } = await savedContext();
  input.role = "code";
  const view = await context.prepareInput(input, {
    ...policy,
    maxInputTokens: 50000,
  });
  expect(view.input.priorReports).toEqual(input.priorReports);
  expect(view.input.openQuestions).toHaveLength(9);
  expect(view.protectedText).toContain(
    JSON.stringify(input.reviewTargets![0].text),
  );
  expect(view.protectedText).toContain(
    JSON.stringify(view.input.openQuestions![0]),
  );
});

test("catalog is constructed only after incident material authorization and counted in context budget", async () => {
  const { input, context } = await savedContext();
  let evidenceReads = 0;
  const original = (context as any).store.get.bind((context as any).store);
  (context as any).store.get = async (...args: any[]) => {
    evidenceReads++;
    return original(...args);
  };
  const malicious = structuredClone(input);
  malicious.materials[0].id = "00000000-0000-0000-0000-000000000000";
  malicious.materials[0].ref.materialId = malicious.materials[0].id;
  await expect(context.prepareInput(malicious, policy)).rejects.toThrow(
    "outside selected",
  );
  expect(evidenceReads).toBe(0);
  const view = await context.prepareInput(input, policy);
  expect(view.input.reviewSources?.length).toBeGreaterThan(0);
  expect(view.estimatedTokens).toBeLessThanOrEqual(policy.maxInputTokens);
});

test("large Chinese catalog shrinks with explicit omissions within the unchanged input envelope", async () => {
  const { createHash } = await import("node:crypto");
  const { input } = await savedContext();
  const content = Array.from(
    { length: 30 },
    (_, i) => `${i}:` + "界".repeat(200),
  ).join("\n");
  const material = {
    id: input.materials[0].id,
    name: "wide.log",
    content,
    hash: createHash("sha256").update(content).digest("hex"),
    revision: 1,
    scope: input.scope,
    kind: "log",
  };
  const pool = {
    query: async (sql: string) =>
      sql.includes("FROM investigations")
        ? {
            rows: [
              {
                id: input.id,
                scope: input.scope,
                status: "running",
                material_ids: [material.id],
              },
            ],
          }
        : sql.includes("FROM materials")
          ? { rows: [material] }
          : { rows: [] },
  } as any;
  const ref = {
    materialId: material.id,
    revision: 1,
    hash: material.hash,
    startLine: 1,
    endLine: 30,
  };
  const selected = {
    ...input,
    materials: [
      { id: material.id, name: material.name, ref, preview: content },
    ],
    reviewTargets: [
      {
        id: "h_log_1",
        role: "log" as const,
        text: "候选",
        evidence: [{ ...ref, endLine: 1 }],
      },
    ],
    priorReports: [],
  };
  const context = new InvestigationContext(
    pool,
    new MaterialStore(pool),
    input.id,
  );
  const view = await context.prepareInput(selected, policy);
  expect(view.estimatedTokens).toBeLessThanOrEqual(16000);
  expect(view.input.reviewSources!.length).toBeGreaterThan(0);
  expect(view.input.omittedReviewSources).toBeGreaterThan(6);
});
