import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { Pool } from "pg";
import { MaterialStore } from "../../packages/investigation/src/materials/store";
import { InvestigationService } from "../../packages/investigation/src/investigation/service";
import { CooperativeRunner } from "../../packages/investigation/src/tasks/coordinator";
import { TaskBoard } from "../../packages/investigation/src/tasks/board";
import { StartupRecovery } from "../../packages/investigation/src/tasks/startup-recovery";
import { BudgetLedger } from "../../packages/investigation/src/budget/ledger";
import type {
  InvestigationInput,
  Report,
} from "../../packages/investigation/src/investigation/types";
import type { SessionOutcome } from "../../packages/investigation/src/runtime/session-recovery";
const pool = new Pool({
  connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
});
const store = new MaterialStore(pool),
  board = new TaskBoard(pool);
const scope = {
  project: "fixture",
  environment: "test",
  version: "v42",
  timeStart: "2026-11-11T00:00:00Z",
  timeEnd: "2026-11-11T01:00:00Z",
  revision: 1,
};
beforeAll(async () => {
  await applyAllMigrations(pool);
});
beforeEach(async () => {
  await pool.query("TRUNCATE materials,budget_accounts CASCADE");
});
afterAll(() => pool.end());
async function setup(conflict = false) {
  const code = await store.save("code.diff", "代码材料记录", scope, "code"),
    log = await store.save("app.log", "日志材料记录", scope);
  let calls = 0,
    request!: InvestigationInput,
    checked!: Report;
  const runner = new CooperativeRunner(pool, board, async (input) => {
    calls++;
    const report: Report = {
      facts: [
        {
          text:
            input.role === "code"
              ? "代码材料记录"
              : input.role === "log"
                ? "日志材料记录"
                : "协调摘要",
          evidence: [input.materials[0].ref],
        },
      ],
      hypotheses: [],
      missing: [],
      conflicts: conflict && input.role === "code" ? ["原始冲突仍待核实"] : [],
      nextChecks: [],
    };
    if (input.role === "coordinator") {
      request = input;
      report.hypothesisReviews = input.reviewTargets!.map((t) => ({
        targetId: t.id,
        verdict: "supported",
        support: [{ ref: t.evidence[0], quote: t.text }],
        against: [],
        nextCheck: "核对更多独立证据",
      }));
      checked = report;
    }
    return report;
  });
  const service = new InvestigationService(pool, store, (input) =>
    runner.run(input),
  );
  const id = await service.createInvestigation(scope, [code.id, log.id], {
    currency: "CNY",
    units: 100000n,
  });
  await service.run(id);
  const run = (
    await pool.query("SELECT run_id FROM investigations WHERE id=$1", [id])
  ).rows[0].run_id;
  await pool.query(
    "UPDATE investigations SET status='running',report=NULL WHERE id=$1",
    [id],
  );
  await pool.query(
    "INSERT INTO investigation_sessions(session_id,investigation_id,scope_revision,scope_snapshot,run_id,material_ids) VALUES($1,$1,1,$2,$3,$4)",
    [id, scope, run, [code.id, log.id]],
  );
  const ledger = new BudgetLedger(pool);
  await ledger.reserve({
    scope: { investigationId: id },
    attemptId: "root",
    maximum: { currency: "CNY", units: 20n },
    kind: "investigation",
    quote: { sessionId: id },
  });
  await ledger.claimDispatch("root");
  await ledger.settle("root", { currency: "CNY", units: 10n });
  return { id, service, checked, request, calls: () => calls };
}
test.each([
  "complete",
  "classified-missing",
  "classified-valid",
  "classified-conflict",
  "missing",
  "partial",
  "wrong-target",
  "wrong-request",
  "incomplete",
  "missing-worker",
  "conflict",
  "global-gap",
])("startup inquiry recovery: %s", async (mode) => {
  const { id, service, checked, request, calls } = await setup(
    mode === "conflict",
  );
  const metadata = {
    role: "coordinator",
    reviewContract: mode.startsWith("classified")
      ? ("classified-v1" as const)
      : undefined,
    requiresReview: true,
    reviewTargets: structuredClone(request.reviewTargets!),
  };
  if (mode === "classified-valid" || mode === "classified-conflict")
    for (const r of checked.hypothesisReviews!)
      for (const q of r.support) {
        q.sourceKind = "observation";
        q.reason = "该记录涉及候选中的现象，需继续核对。";
      }
  if (mode === "classified-conflict")
    checked.hypothesisReviews![0].against = [
      checked.hypothesisReviews![1].support[0],
    ];
  if (mode === "global-gap") checked.missing = ["协调者需要完整部署记录"];
  if (mode === "missing") delete checked.hypothesisReviews;
  if (mode === "partial") checked.hypothesisReviews!.pop();
  if (mode === "wrong-target")
    checked.hypothesisReviews![0].targetId = "unknown";
  if (mode === "wrong-request") metadata.reviewTargets[0].text = "另一项判断";
  if (mode === "missing-worker")
    await pool.query(
      "UPDATE task_artifacts SET valid=false WHERE task_id IN (SELECT id FROM tasks WHERE investigation_id=$1 AND role='log')",
      [id],
    );
  const outcome: SessionOutcome =
    mode === "incomplete"
      ? { state: "incomplete", metadata }
      : { state: "completed", report: checked, metadata };
  await new StartupRecovery(pool, async () => outcome).recover();
  const result = await service.get(id);
  expect(result.status).toBe(
    ["complete", "classified-valid"].includes(mode) ? "completed" : "partial",
  );
  expect(result.report.inquiry?.state).toBe(
    ["complete", "classified-valid", "conflict", "global-gap"].includes(mode)
      ? "reviewed"
      : "incomplete",
  );
  expect(result.report.facts.map((f) => f.text)).toEqual(
    mode === "missing-worker"
      ? ["代码材料记录"]
      : ["代码材料记录", "日志材料记录"],
  );
  expect(result.report.facts.map((f) => f.origin?.role)).toEqual(
    mode === "missing-worker" ? ["code"] : ["code", "log"],
  );
  if (mode === "conflict")
    expect(
      result.report.localNotes?.flatMap((n) => n.conflicts ?? []),
    ).toContain("原始冲突仍待核实");
  if (mode === "global-gap")
    expect(result.report.missing).toContain("协调者需要完整部署记录");
  expect(calls()).toBe(3);
  expect(
    (await pool.query("SELECT count(*)::int AS n FROM budget_attempts")).rows[0]
      .n,
  ).toBe(1);
});
