import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { priceSnapshotFixture } from "../support/deepseek-price-snapshot";
import { beforeAll, beforeEach, afterAll, test, expect } from "vitest";
import { Pool } from "pg";
import { BudgetLedger } from "../../packages/investigation/src/budget/ledger";
const pool = new Pool({
    connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
  }),
  ledger = new BudgetLedger(pool);
beforeAll(async () => {
  await applyAllMigrations(pool);
});
beforeEach(async () => {
  await pool.query("TRUNCATE materials,budget_accounts CASCADE");
  await pool.query(
    "INSERT INTO budget_accounts(id,currency,unit_scale,limit_units,max_calls,authorization_expires_at) VALUES('auth','CNY',6,1000,1,now()+interval '1 hour')",
  );
  for (const id of ["a", "b"])
    await pool.query(
      "INSERT INTO budget_accounts(id,currency,unit_scale,limit_units,parent_id) VALUES($1,'CNY',6,1000,'auth')",
      [id],
    );
});
afterAll(() => pool.end());
test("global call cap serializes competing investigations under one authorization", async () => {
  for (const id of ["a", "b"])
    await ledger.reserve({
      scope: { investigationId: id, experimentId: "auth" },
      attemptId: id,
      maximum: { currency: "CNY", units: 100n },
      kind: "investigation",
    });
  const results = await Promise.allSettled(
    ["a", "b"].map((id) => ledger.claimDispatch(id)),
  );
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
});
test("expired authorization blocks dispatch after a prior reservation", async () => {
  await ledger.reserve({
    scope: { investigationId: "a", experimentId: "auth" },
    attemptId: "late",
    maximum: { currency: "CNY", units: 100n },
    kind: "investigation",
  });
  await pool.query(
    "UPDATE budget_accounts SET authorization_expires_at=now()-interval '1 second' WHERE id='auth'",
  );
  await expect(ledger.claimDispatch("late")).rejects.toThrow("expired");
  expect(
    (
      await pool.query(
        "SELECT dispatched_at FROM budget_attempts WHERE id='late'",
      )
    ).rows[0].dispatched_at,
  ).toBeNull();
});
test("real evaluation shares the authorized account and cannot mint another spending root", async () => {
  const { EvaluationApi } = await import(
    "../../packages/investigation/src/evaluation/api"
  );
  const { buildRealConfig } = await import(
    "../../packages/investigation/src/provider/deepseek"
  );
  const config = buildRealConfig(
    {
      data: [
        {
          id: "deepseek-flash",
          context_window: 1048576,
          max_output_tokens: 393216,
          input_modalities: ["text"],
        },
      ],
    },
    { totalUnits: "10000000", maxCalls: 4, model: "deepseek-flash" },
    priceSnapshotFixture(),
  );
  config.authorization = {
    totalUnits: "10000000",
    maxCalls: 4,
    model: "deepseek-flash",
    accountId: "auth",
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  };
  await pool.query(
    "UPDATE budget_accounts SET limit_units=10000000,max_calls=4 WHERE id='auth'",
  );
  const api = new EvaluationApi(
    pool,
    () => async (input) => ({
      facts: [{ text: "fixture-only", evidence: [input.materials[0].ref] }],
      hypotheses: [],
      conflicts: [],
      missing: [],
      nextChecks: [],
    }),
    process.cwd(),
    config,
  );
  await expect(
    api.createExperiment(
      "different-root",
      { currency: "CNY", units: 10000000n },
      6000000n,
      "auto",
      "real",
    ),
  ).rejects.toThrow("shared parent");
  const exp = await api.createExperiment(
    "auth",
    { currency: "CNY", units: 10000000n },
    6000000n,
    "auto",
    "real",
  );
  const { runId } = await api.startEvaluationCase({
    caseId: "missing-evidence",
    arm: "B1",
    repeat: 0,
    experimentId: "auth",
    configHash: exp.configHash,
  });
  await api.wait(runId);
  expect(
    (
      await pool.query("SELECT parent_id FROM budget_accounts WHERE id=$1", [
        runId,
      ])
    ).rows[0].parent_id,
  ).toBe("auth");
  expect(((await api.getEvaluationResult(runId)) as any).billing_basis).toBe(
    "peak-price-upper-bound",
  );
});
