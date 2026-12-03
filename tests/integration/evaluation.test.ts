import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { beforeAll, beforeEach, afterAll, test, expect } from "vitest";
import { Pool } from "pg";
import { EvaluationApi } from "../../packages/investigation/src/evaluation/api";
import { BudgetLedger } from "../../packages/investigation/src/budget/ledger";
const pool = new Pool({
  connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
});
beforeAll(async () => {
  await applyAllMigrations(pool);
});
beforeEach(async () => {
  await pool.query("TRUNCATE materials,budget_accounts CASCADE");
});
afterAll(() => pool.end());
test("evaluation cases bind parent budgets, isolate memory scope and reuse idempotent run IDs", async () => {
  const seen: string[] = [];
  const api = new EvaluationApi(pool, () => async (input) => {
    seen.push(input.scope.project);
    const scope = await new BudgetLedger(pool).scopeForInvestigation(input.id);
    expect(scope.experimentId).toBe("experiment");
    const ledger = new BudgetLedger(pool);
    await ledger.reserve({
      scope,
      attemptId: input.id,
      maximum: { currency: "CNY", units: 20n },
      kind: "investigation",
    });
    await ledger.claimDispatch(input.id);
    await ledger.settle(input.id, { currency: "CNY", units: 10n });
    return {
      facts: [{ text: "fixture timeout", evidence: [input.materials[0].ref] }],
      hypotheses: [],
      conflicts: [],
      missing: [],
      nextChecks: [],
    };
  });
  const experiment = await api.createExperiment(
    "experiment",
    { currency: "CNY", units: 1000n },
    100n,
    "auto",
    "test",
  );
  const request = {
    caseId: "timeout-v42",
    arm: "B1" as const,
    repeat: 0,
    experimentId: "experiment",
    configHash: experiment.configHash,
  };
  const a = await api.startEvaluationCase(request),
    b = await api.startEvaluationCase(request);
  expect(a.runId).toBe(b.runId);
  await api.wait(a.runId);
  const result: any = await api.getEvaluationResult(a.runId);
  expect(result.state).toBe("finished");
  expect(result.expense).toBe("10");
  expect(result.passed).toBeNull();
  expect(seen).toHaveLength(1);
  expect(seen[0]).toContain("eval:");
  expect(
    (await new BudgetLedger(pool).balance({ investigationId: "experiment" }))
      .settled.units,
  ).toBe(10n);
});
test("real evaluation is blocked without qualified paid execution wiring", async () => {
  let calls = 0;
  const api = new EvaluationApi(pool, () => async () => {
    calls++;
    throw Error("unexpected");
  });
  await expect(
    api.createExperiment(
      "real",
      { currency: "CNY", units: 1000n },
      100n,
      "config",
      "real",
    ),
  ).rejects.toThrow();
  expect(calls).toBe(0);
});
test("catalog drives different cases and explicit versioned rubric reviews", async () => {
  const api = new EvaluationApi(pool, () => async (input) => ({
    facts: [{ text: "fixture only", evidence: [input.materials[0].ref] }],
    hypotheses: [],
    conflicts: [],
    missing: [],
    nextChecks: [],
  }));
  const catalog = await api.catalog();
  expect(catalog.cases).toHaveLength(9);
  expect(
    catalog.cases.find((c: any) => c.id === "prior-version-lead")
      .truth_reviewed,
  ).toBe(false);
  expect(catalog.arms.C1.contextMode).toBe("billion");
  const e = await api.createExperiment(
    "generic",
    { currency: "CNY", units: 1000000n },
    100000n,
    "auto",
    "test",
  );
  const { runId } = await api.startEvaluationCase({
    caseId: "missing-evidence",
    arm: "A-no-memory",
    repeat: 0,
    experimentId: "generic",
    configHash: e.configHash,
  });
  await api.wait(runId);
  const result: any = await api.getEvaluationResult(runId);
  expect(result.case_id).toBe("missing-evidence");
  expect(result.passed).toBeNull();
  const criteria = Object.fromEntries(catalog.rubricKeys.map((k) => [k, true]));
  await expect(
    api.review(runId, {
      reportHash: "stale",
      actor: "fixture-reviewer",
      criteria,
      notes: "synthetic test review",
    }),
  ).rejects.toThrow("changed");
  await api.review(runId, {
    reportHash: result.report_hash,
    actor: "fixture-reviewer",
    criteria,
    notes: "synthetic test review, not human acceptance",
  });
  expect(((await api.getEvaluationResult(runId)) as any).passed).toBe(true);
  await api.review(runId, {
    reportHash: result.report_hash,
    actor: "fixture-reviewer",
    criteria: { ...criteria, evidence: false },
    notes: "corrected synthetic review",
  });
  expect(((await api.getEvaluationResult(runId)) as any).passed).toBe(false);
  expect(
    (
      await pool.query("SELECT * FROM evaluation_reviews WHERE run_id=$1", [
        runId,
      ])
    ).rowCount,
  ).toBe(2);
});
test("controlled memory seeds stay scoped and never copy expected answers into input", async () => {
  let seen: any;
  const api = new EvaluationApi(pool, () => async (input) => {
    seen = input;
    return {
      facts: [{ text: "fixture only", evidence: [input.materials[0].ref] }],
      hypotheses: [],
      conflicts: [],
      missing: [],
      nextChecks: [],
    };
  });
  const e = await api.createExperiment(
    "seed-exp",
    { currency: "CNY", units: 1000000n },
    100000n,
    "auto",
    "test",
  );
  const { runId } = await api.startEvaluationCase({
    caseId: "misleading-history",
    arm: "C2",
    repeat: 0,
    experimentId: "seed-exp",
    configHash: e.configHash,
  });
  await api.wait(runId);
  expect(seen.memoryEnabled).toBe(true);
  expect(JSON.stringify(seen)).not.toContain("rubric");
  const { ExperienceStore } = await import(
    "../../packages/investigation/src/memory/experience"
  );
  const historical = await new ExperienceStore(pool).searchExperience(
    seen.scope,
    "v40",
  );
  expect(historical).toHaveLength(1);
  expect(historical[0]).toMatchObject({
    historical: true,
    applicability: {
      version: "v40",
      currentVersion: seen.scope.version,
      versionCompatibility: "requires_verification",
    },
  });
  expect(((await api.getEvaluationResult(runId)) as any).seed_count).toBe(1);
});

test("execution manifest is persisted and old/mismatched implementations are not comparable", async () => {
  const api = new EvaluationApi(pool, () => async (input) => ({
    facts: [{ text: "fixture", evidence: [input.materials[0].ref] }],
    hypotheses: [],
    conflicts: [],
    missing: [],
    nextChecks: [],
  }));
  const exp = await api.createExperiment(
    "manifest-exp",
    { currency: "CNY", units: 1000n },
    100n,
    "auto",
    "test",
  );
  const { runId } = await api.startEvaluationCase({
    caseId: "timeout-v42",
    arm: "B1",
    repeat: 0,
    experimentId: "manifest-exp",
    configHash: exp.configHash,
  });
  await api.wait(runId);
  const result: any = await api.getEvaluationResult(runId);
  expect(result.implementation_matches).toBe(true);
  expect(result.execution_manifest.implementation.contentHash).toMatch(
    /^[a-f0-9]{64}$/,
  );
  expect(result.execution_manifest.models[0].resolvedModelVersion).toBeNull();
  await pool.query(
    "UPDATE evaluation_runs SET execution_manifest=jsonb_set(execution_manifest,'{implementation,contentHash}','\"different\"') WHERE run_id=$1",
    [runId],
  );
  expect(((await api.getEvaluationResult(runId)) as any).protocol_valid).toBe(
    false,
  );
  await pool.query(
    "UPDATE evaluation_runs SET execution_manifest=NULL WHERE run_id=$1",
    [runId],
  );
  const legacy: any = await api.getEvaluationResult(runId);
  expect(legacy.execution_mode).toBe("legacy-unknown");
  expect(legacy.passed).toBeNull();
  expect(legacy.protocol_valid).toBe(false);
});

test("new evaluation run refuses implementation drift after runtime startup without dispatch", async () => {
  const { mkdtemp, mkdir, writeFile, copyFile, rm } = await import(
    "node:fs/promises"
  );
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const root = await mkdtemp(join(tmpdir(), "eval-drift-"));
  let calls = 0;
  try {
    await mkdir(join(root, "evaluation/data"), { recursive: true });
    await copyFile(
      "evaluation/data/cases.json",
      join(root, "evaluation/data/cases.json"),
    );
    await mkdir(join(root, "packages/investigation/demo"), { recursive: true });
    await writeFile(
      join(root, "packages/investigation/demo/provider.mjs"),
      "v1",
    );
    const api = new EvaluationApi(
      pool,
      () => async () => {
        calls++;
        throw Error("should not dispatch");
      },
      root,
    );
    const exp = await api.createExperiment(
      "drift-exp",
      { currency: "CNY", units: 1000n },
      100n,
      "auto",
      "test",
    );
    await writeFile(
      join(root, "packages/investigation/demo/provider.mjs"),
      "v2",
    );
    await expect(
      api.startEvaluationCase({
        caseId: "timeout-v42",
        arm: "B1",
        repeat: 0,
        experimentId: "drift-exp",
        configHash: exp.configHash,
      }),
    ).rejects.toThrow("implementation changed");
    expect(calls).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
