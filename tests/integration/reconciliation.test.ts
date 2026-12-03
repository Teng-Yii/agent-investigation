import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { beforeAll, beforeEach, afterAll, test, expect } from "vitest";
import { Pool } from "pg";
import { TaskBoard } from "../../packages/investigation/src/tasks/board";
import { Reconciler } from "../../packages/investigation/src/tasks/reconcile";
import { Outbox } from "../../packages/investigation/src/events/outbox";
import { InvestigationService } from "../../packages/investigation/src/investigation/service";
import { MaterialStore } from "../../packages/investigation/src/materials/store";
import { BudgetLedger } from "../../packages/investigation/src/budget/ledger";
const pool = new Pool({
  connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
});
let now = 1000,
  inv: string;
const board = new TaskBoard(pool, () => now);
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
  now = 1000;
  await pool.query("TRUNCATE materials,budget_accounts CASCADE");
  inv = await new InvestigationService(
    pool,
    new MaterialStore(pool),
    async () => {
      throw new Error("unused");
    },
  ).createInvestigation(scope, [], { currency: "CNY", units: 100000n });
});
afterAll(() => pool.end());
async function running() {
  const id = await board.enqueueTask({
    investigationId: inv,
    role: "log",
    scopeRevision: 1,
    dependsOn: [],
  });
  const lease = await board.claimTask(id, "old");
  now = lease.expiry + 1;
  return { id, lease };
}
test("committed session outcome is replayed once without a model call", async () => {
  const { id, lease } = await running();
  let reads = 0;
  const r = new Reconciler(
    pool,
    board,
    async () => {
      reads++;
      return {
        state: "completed" as const,
        artifact: {
          taskId: id,
          attemptId: lease.attemptId,
          scopeRevision: 1,
          claims: [],
          evidence: [],
          openQuestions: [],
        },
      };
    },
    () => now,
  );
  expect((await r.reconcile(inv)).replayed).toEqual([id]);
  expect((await r.reconcile(inv)).replayed).toEqual([]);
  expect(reads).toBe(1);
  expect(
    (await pool.query("SELECT count(*)::int AS n FROM task_artifacts")).rows[0]
      .n,
  ).toBe(1);
});
test("unknown provider outcome keeps reservation and does not redispatch", async () => {
  const { id } = await running();
  const ledger = new BudgetLedger(pool);
  await ledger.reserve({
    scope: { investigationId: inv },
    attemptId: "lost",
    maximum: { currency: "CNY", units: 600n },
    kind: "investigation",
  });
  await ledger.claimDispatch("lost");
  const r = new Reconciler(
    pool,
    board,
    async () => ({ state: "unknown" as const }),
    () => now,
  );
  expect((await r.reconcile(inv)).pendingUnknown).toEqual([id]);
  expect((await ledger.balance({ investigationId: inv })).unknown.units).toBe(
    600n,
  );
  await expect(board.claimTask(id, "new")).rejects.toThrow();
});
test("old scope and cancelled tasks are not revived by replay", async () => {
  const { id } = await running();
  await board.reviseScope(inv, {
    ...scope,
    environment: "production",
    revision: 2,
  });
  let reads = 0;
  const r = new Reconciler(
    pool,
    board,
    async () => {
      reads++;
      return { state: "unknown" as const };
    },
    () => now,
  );
  expect((await r.reconcile(inv)).invalidated).toEqual([id]);
  expect(reads).toBe(0);
  await board.cancel(inv);
  await r.reconcile(inv);
  expect(reads).toBe(0);
});
test("input outbox orders cancellation before correction before ordinary messages", async () => {
  const outbox = new Outbox(pool);
  await outbox.submit(inv, "message", { text: "normal" });
  await outbox.submit(inv, "correction", { scope: { ...scope, revision: 2 } });
  await outbox.submit(inv, "cancel", {});
  expect((await outbox.pendingInputs(inv)).map((e) => e.kind)).toEqual([
    "input.cancel",
    "input.correction",
    "input.message",
  ]);
});
test("duplicate event consumption commits its SQL effect only once", async () => {
  const outbox = new Outbox(pool);
  const id = await outbox.submit(inv, "message", { text: "normal" });
  let calls = 0;
  const consume = () =>
    outbox.consume(id, "fixture", async (db) => {
      calls++;
      await db.query("UPDATE investigations SET error='consumed' WHERE id=$1", [
        inv,
      ]);
    });
  const results = await Promise.all([consume(), consume()]);
  expect(results.filter(Boolean)).toHaveLength(1);
  expect(calls).toBe(1);
});
test("durable input processor applies cancel first and never revives from older inputs", async () => {
  const { InputProcessor } = await import(
    "../../packages/investigation/src/events/input-processor"
  );
  const outbox = new Outbox(pool);
  await outbox.submit(inv, "message", { text: "continue" });
  await outbox.submit(inv, "correction", { scope: { ...scope, revision: 2 } });
  await outbox.submit(inv, "cancel", {});
  let cancellations = 0;
  const processor = new InputProcessor(pool, board, async () => {
    cancellations++;
  });
  await processor.drain(inv);
  await processor.drain(inv);
  expect(
    (
      await pool.query("SELECT status,scope FROM investigations WHERE id=$1", [
        inv,
      ])
    ).rows[0],
  ).toMatchObject({ status: "cancelled", scope: { revision: 1 } });
  expect(cancellations).toBe(1);
  expect(await outbox.pendingInputs(inv)).toHaveLength(0);
});
test("follow-up messages persist as new input revisions rather than mutating in-flight context", async () => {
  const { InputProcessor } = await import(
    "../../packages/investigation/src/events/input-processor"
  );
  const outbox = new Outbox(pool);
  await outbox.submit(inv, "message", {
    text: "check pool wait; password=fixture-secret",
  });
  await new InputProcessor(pool, board, async () => {}).drain(inv);
  expect(
    (await pool.query("SELECT scope FROM investigations WHERE id=$1", [inv]))
      .rows[0].scope.revision,
  ).toBe(2);
  const note = (
    await pool.query(
      "SELECT text FROM investigation_notes WHERE investigation_id=$1",
      [inv],
    )
  ).rows[0].text;
  expect(note).toContain("check pool wait");
  expect(note).not.toContain("fixture-secret");
});
test("malformed correction is rejected before it can block the input queue", async () => {
  const outbox = new Outbox(pool);
  await expect(
    outbox.submit(inv, "correction", { scope: null }),
  ).rejects.toThrow("Incomplete scope");
  expect(await outbox.pendingInputs(inv)).toHaveLength(0);
});
