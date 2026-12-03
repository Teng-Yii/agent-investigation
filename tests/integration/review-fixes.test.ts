import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { beforeAll, beforeEach, afterAll, test, expect } from "vitest";
import { Pool } from "pg";
import { MaterialStore } from "../../packages/investigation/src/materials/store";
import { InvestigationService } from "../../packages/investigation/src/investigation/service";
import { BudgetLedger } from "../../packages/investigation/src/budget/ledger";
import { materialFingerprint } from "../../packages/investigation/src/tasks/report-contract";
import { StartupRecovery } from "../../packages/investigation/src/tasks/startup-recovery";
import { Outbox } from "../../packages/investigation/src/events/outbox";
import { InputProcessor } from "../../packages/investigation/src/events/input-processor";
import { TaskBoard } from "../../packages/investigation/src/tasks/board";
import { ExperienceStore } from "../../packages/investigation/src/memory/experience";
import { MemoryIndexWorker } from "../../packages/investigation/src/memory/index-worker";
import { createMemoryTools } from "../../packages/investigation/src/memory/tools";
import { MemoryDependencies } from "../../packages/investigation/src/memory/dependencies";
import { resolveBudgetScope } from "../../packages/investigation/src/runtime/budget-scope";
const pool = new Pool({
    connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
  }),
  materials = new MaterialStore(pool);
const scope = {
  project: "fixture",
  environment: "test",
  version: "v42",
  timeStart: "2026-11-11T00:00:00Z",
  timeEnd: "2026-11-11T01:00:00Z",
  revision: 1,
};
const report = (ref: any) => ({
  facts: [{ text: "timeout observation", evidence: [ref] }],
  hypotheses: [],
  conflicts: [],
  missing: [],
  nextChecks: [],
});
beforeAll(async () => {
  await applyAllMigrations(pool);
});
beforeEach(async () => {
  await pool.query("TRUNCATE materials,budget_accounts CASCADE");
});
afterAll(() => pool.end());
async function setup() {
  const item = await materials.save("app.log", "timeout", scope);
  const service = new InvestigationService(pool, materials, async () =>
    report(item.ref),
  );
  const id = await service.createInvestigation(scope, [item.id], {
    currency: "CNY",
    units: 100000n,
  });
  return { id, item, service };
}
test("startup replays a settled completed root session without invoking a model", async () => {
  const { id, item, service } = await setup();
  await service.run(id);
  const inv = (
    await pool.query("SELECT run_id FROM investigations WHERE id=$1", [id])
  ).rows[0];
  await pool.query(
    "UPDATE investigations SET status='running',report=NULL WHERE id=$1",
    [id],
  );
  await pool.query(
    "INSERT INTO investigation_sessions(session_id,investigation_id,scope_revision,scope_snapshot,run_id,material_ids) VALUES($1,$2,1,$3::jsonb,$4,$5)",
    [id, id, JSON.stringify(scope), inv.run_id, [item.id]],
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
  const board = new TaskBoard(pool);
  const taskId = await board.enqueueTask({
    investigationId: id,
    role: "log",
    scopeRevision: 1,
    dependsOn: [],
    key:
      "log:1:" +
      materialFingerprint([
        {
          id: item.id,
          name: "app.log",
          kind: "log",
          preview: "",
          ref: item.ref,
        },
      ]),
  });
  const lease = await board.claimTask(taskId, "log");
  const worker = { ...report(item.ref), missing: ["角色局部缺口"] };
  await board.acceptArtifact(lease, {
    taskId,
    attemptId: lease.attemptId,
    scopeRevision: 1,
    claims: worker.facts,
    evidence: [item.ref],
    openQuestions: worker.missing,
    report: worker,
  });
  await new StartupRecovery(
    pool,
    async () => ({
      state: "completed",
      report: report(item.ref),
    }),
    "demo-legacy",
  ).recover();
  expect((await service.get(id)).status).toBe("completed");
  expect((await service.get(id)).report.localNotes?.[0].missing).toContain(
    "角色局部缺口",
  );
  expect(
    (await pool.query("SELECT count(*)::int AS n FROM budget_attempts")).rows[0]
      .n,
  ).toBe(1);
});
test("startup conservatively converts dispatched reservations to unknown and drains durable cancel", async () => {
  const { id, service } = await setup();
  await pool.query("UPDATE investigations SET status='running' WHERE id=$1", [
    id,
  ]);
  const ledger = new BudgetLedger(pool);
  await ledger.reserve({
    scope: { investigationId: id },
    attemptId: "lost",
    maximum: { currency: "CNY", units: 20n },
    kind: "investigation",
  });
  await ledger.claimDispatch("lost");
  await new Outbox(pool).submit(id, "cancel", {});
  await new StartupRecovery(pool, async () => ({ state: "missing" })).recover();
  expect((await service.get(id)).status).toBe("cancelled");
  expect((await ledger.balance({ investigationId: id })).unknown.units).toBe(
    20n,
  );
});
test("replacement materials allow an existing corrected investigation to progress", async () => {
  const { id, service } = await setup();
  await service.run(id);
  const outbox = new Outbox(pool),
    board = new TaskBoard(pool),
    processor = new InputProcessor(pool, board, async () => {});
  await outbox.submit(id, "correction", {
    scope: { ...scope, environment: "new-env", revision: 2 },
  });
  await processor.drain(id);
  expect((await service.run(id)).status).toBe("waiting_user");
  const replacement = await materials.save("new.log", "new timeout", {
    ...scope,
    environment: "new-env",
    revision: 2,
  });
  await outbox.submit(id, "materials", {
    materialIds: [replacement.id],
    revision: 2,
  });
  await processor.drain(id);
  const updated = new InvestigationService(pool, materials, async () =>
    report(replacement.ref),
  );
  expect((await updated.run(id)).status).toBe("completed");
  expect(
    (await pool.query("SELECT scope FROM investigations WHERE id=$1", [id]))
      .rows[0].scope.revision,
  ).toBe(3);
});
test.each(["retract", "scope"])(
  "consumed memory blocks next request after %s and hides derived report",
  async (kind) => {
    const a = await setup();
    await a.service.run(a.id);
    const mem = new ExperienceStore(pool),
      index = new MemoryIndexWorker(pool),
      experience = await mem.draftExperience(a.id);
    await mem.confirmExperience(experience, 1, {
      actor: "fixture",
      verifiedOutcome: "timeout verified",
    });
    await index.process(experience);
    const b = await setup();
    await b.service.run(b.id);
    const inv = (
      await pool.query("SELECT run_id FROM investigations WHERE id=$1", [b.id])
    ).rows[0];
    await pool.query("UPDATE investigations SET status='running' WHERE id=$1", [
      b.id,
    ]);
    await pool.query(
      "INSERT INTO investigation_sessions(session_id,investigation_id,scope_revision,scope_snapshot,run_id) VALUES($1,$2,1,$3::jsonb,$4)",
      [b.id, b.id, JSON.stringify(scope), inv.run_id],
    );
    const deps = new MemoryDependencies(pool);
    const tools = createMemoryTools(mem, scope, (hits) =>
      deps.record(b.id, hits),
    );
    await tools[0].execute({ query: "timeout" }, {
      signal: new AbortController().signal,
    } as any);
    expect(await resolveBudgetScope(pool, b.id)).toBeDefined();
    if (kind === "retract")
      await mem.retractExperience(experience, 2, "corrected");
    else
      await new TaskBoard(pool).reviseScope(a.id, {
        ...scope,
        environment: "other",
        revision: 2,
      });
    expect(await resolveBudgetScope(pool, b.id)).toBeUndefined();
    await pool.query(
      "UPDATE investigations SET status='completed' WHERE id=$1",
      [b.id],
    );
    expect((await b.service.get(b.id)).status).toBe("waiting_user");
  },
);
test("explicit budget increase is audited without clearing unknown fees", async () => {
  const { id, service } = await setup();
  const ledger = new BudgetLedger(pool);
  await ledger.reserve({
    scope: { investigationId: id },
    attemptId: "unknown",
    maximum: { currency: "CNY", units: 20n },
    kind: "investigation",
  });
  await ledger.claimDispatch("unknown");
  await ledger.markUnknown("unknown");
  const outbox = new Outbox(pool);
  await outbox.submit(id, "budget", {
    limitUnits: "200000",
    previousLimit: "100000",
  });
  await new InputProcessor(pool, new TaskBoard(pool), async () => {}).drain(id);
  expect(
    (
      await pool.query("SELECT limit_units FROM budget_accounts WHERE id=$1", [
        id,
      ])
    ).rows[0].limit_units,
  ).toBe("200000");
  expect((await ledger.balance({ investigationId: id })).unknown.units).toBe(
    20n,
  );
  expect(
    (
      await pool.query("SELECT * FROM budget_adjustments WHERE account_id=$1", [
        id,
      ])
    ).rowCount,
  ).toBe(1);
});
test("source withdrawal cancels consumers and retains their dependency audit", async () => {
  const a = await setup();
  await a.service.run(a.id);
  const mem = new ExperienceStore(pool),
    exp = await mem.draftExperience(a.id);
  await mem.confirmExperience(exp, 1, {
    actor: "fixture",
    verifiedOutcome: "timeout confirmed",
  });
  await new MemoryIndexWorker(pool).process(exp);
  const b = await setup();
  await b.service.run(b.id);
  const run = (
    await pool.query("SELECT run_id FROM investigations WHERE id=$1", [b.id])
  ).rows[0];
  await pool.query(
    "INSERT INTO investigation_sessions(session_id,investigation_id,scope_revision,scope_snapshot,run_id) VALUES($1,$2,1,$3::jsonb,$4)",
    [b.id, b.id, JSON.stringify(scope), run.run_id],
  );
  await new MemoryDependencies(pool).record(b.id, [{ id: exp, revision: 2 }]);
  const cancelled: string[] = [];
  const { MaterialWithdrawal } = await import(
    "../../packages/investigation/src/memory/withdrawal"
  );
  const result = await new MaterialWithdrawal(pool, async (id) => {
    cancelled.push(id);
  }).withdrawMaterial(a.item.id, "fixture source removed");
  expect(result.affected).toContain(b.id);
  expect(cancelled).toContain(b.id);
  expect((await b.service.get(b.id)).status).toBe("waiting_user");
  expect(
    (
      await pool.query(
        "SELECT * FROM memory_consumptions WHERE session_id=$1",
        [b.id],
      )
    ).rowCount,
  ).toBe(1);
});
