import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { afterAll, beforeAll, beforeEach, expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { MaterialStore } from "../../packages/investigation/src/materials/store";
import { InvestigationService } from "../../packages/investigation/src/investigation/service";
import { CooperativeRunner } from "../../packages/investigation/src/tasks/coordinator";
import { TaskBoard } from "../../packages/investigation/src/tasks/board";
import { StartupRecovery } from "../../packages/investigation/src/tasks/startup-recovery";
import { InputProcessor } from "../../packages/investigation/src/events/input-processor";
import { Outbox } from "../../packages/investigation/src/events/outbox";
import { BudgetLedger } from "../../packages/investigation/src/budget/ledger";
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
const report = (ref: any, text = "材料记载请求超时") => ({
  facts: [{ text, evidence: [ref] }],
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
async function setup(cooperative = false) {
  const log = await store.save("old.log", "请求超时", scope),
    code = await store.save("code.diff", "调用下游", scope, "code");
  const runner = new CooperativeRunner(
    pool,
    board,
    async (input) => report(input.materials[0].ref),
    async () => {},
    2,
    true,
  );
  const service = new InvestigationService(
    pool,
    store,
    cooperative ? (input) => runner.run(input) : async () => report(log.ref),
  );
  const id = await service.createInvestigation(
    scope,
    cooperative ? [code.id, log.id] : [log.id],
    { currency: "CNY", units: 100000n },
  );
  await service.run(id);
  return { id, log, code, service };
}
test("retry drains durable cancellation after the input was committed", async () => {
  const { id } = await setup();
  const old = (
    await pool.query("SELECT run_id FROM investigations WHERE id=$1", [id])
  ).rows[0].run_id;
  await new Outbox(pool).submit(id, "message", { text: "检查新增日志" });
  const calls: any[] = [];
  const processor = new InputProcessor(pool, board, async (...args) => {
    calls.push(args);
    if (calls.length === 1) throw Error("transient cancel");
  });
  await expect(processor.drain(id)).rejects.toThrow("transient cancel");
  expect(await new Outbox(pool).pendingInputs(id)).toHaveLength(0);
  const newRun = randomUUID();
  await pool.query("UPDATE investigations SET run_id=$2 WHERE id=$1", [
    id,
    newRun,
  ]);
  await processor.drain(id);
  await processor.drain(id);
  expect(calls).toEqual([
    [id, old],
    [id, old],
  ]);
});
test("a later input failure cannot discard the earlier cancellation effect", async () => {
  const { id } = await setup();
  const box = new Outbox(pool);
  await box.submit(id, "message", { text: "先提交" });
  await box.submit(id, "message", { text: "后失败" });
  const original = board.applyInput.bind(board);
  let n = 0;
  const failing = Object.create(board);
  failing.applyInput = async (...args: any[]) => {
    if (++n === 2) throw Error("db transient");
    return original(args[0], args[1]);
  };
  let calls = 0;
  const processor = new InputProcessor(pool, failing, async () => {
    calls++;
  });
  await expect(processor.drain(id)).rejects.toThrow("db transient");
  expect(calls).toBe(1);
});
test("recovery rejects old log artifacts after an added log, retaining code provenance", async () => {
  const { id, log, code, service } = await setup(true);
  const extra = await store.save("new.log", "反证", scope);
  await new Outbox(pool).submit(id, "materials", {
    revision: 1,
    materialIds: [code.id, log.id, extra.id],
  });
  await new InputProcessor(pool, board, async () => {}).drain(id);
  await new StartupRecovery(pool, async () => ({ state: "missing" })).recover();
  const result = await service.get(id);
  expect(result.status).not.toBe("completed");
  expect(result.report.missing.join(" ")).toMatch(/log|日志/);
  expect(
    result.report.facts.some((f) => f.origin?.materials.includes("new.log")),
  ).toBe(false);
  expect((await board.list(id)).find((t) => t.role === "log")?.status).toBe(
    "invalidated",
  );
});
test("invalidated log role remains a recovery gap after an environment correction", async () => {
  const { id, service } = await setup(true);
  await board.reviseScope(id, {
    ...scope,
    environment: "production",
    revision: 2,
  });
  await new StartupRecovery(pool, async () => ({ state: "missing" })).recover();
  expect((await service.get(id)).status).not.toBe("completed");
  expect((await service.get(id)).report.missing.join(" ")).toMatch(/log|日志/);
});
test("unchanged cooperative materials recover safely", async () => {
  const { id, service } = await setup(true);
  await pool.query(
    "UPDATE investigations SET status='running',report=NULL WHERE id=$1",
    [id],
  );
  await new StartupRecovery(pool, async () => ({ state: "missing" })).recover();
  const result = await service.get(id);
  expect(result.status).toBe("partial");
  expect(result.report.inquiry?.state).toBe("incomplete");
  expect(result.report.facts).toHaveLength(2);
  expect(result.report.facts.map((f) => f.origin?.role).sort()).toEqual([
    "code",
    "log",
  ]);
  expect(
    (await pool.query("SELECT count(*)::int AS n FROM budget_attempts")).rows[0]
      .n,
  ).toBe(0);
});
test.each([
  "当前环境为 production，材料记载超时",
  "This report is entirely English",
])("root recovery enforces generated contract: %s", async (text) => {
  const { id, log, service } = await setup();
  const run = (
    await pool.query("SELECT run_id FROM investigations WHERE id=$1", [id])
  ).rows[0].run_id;
  await pool.query(
    "UPDATE investigations SET status='running',report=NULL WHERE id=$1",
    [id],
  );
  await pool.query(
    "INSERT INTO investigation_sessions(session_id,investigation_id,scope_revision,scope_snapshot,run_id,material_ids) VALUES($1,$1,1,$2,$3,$4)",
    [id, scope, run, [log.id]],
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
  await new StartupRecovery(pool, async () => ({
    state: "completed",
    report: report(log.ref, text),
  })).recover();
  expect((await service.get(id)).status).toBe("waiting_user");
});
test("settled root session cannot cite an unbound selected material", async () => {
  const { id, log, code, service } = await setup();
  const run = (
    await pool.query("SELECT run_id FROM investigations WHERE id=$1", [id])
  ).rows[0].run_id;
  await pool.query(
    "UPDATE investigations SET status='running',report=NULL,material_ids=$2 WHERE id=$1",
    [id, [log.id, code.id]],
  );
  await pool.query(
    "INSERT INTO investigation_sessions(session_id,investigation_id,scope_revision,scope_snapshot,run_id,material_ids) VALUES($1,$1,1,$2,$3,$4)",
    [id, scope, run, [log.id]],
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
  await new StartupRecovery(pool, async () => ({
    state: "completed",
    report: report(code.ref),
  })).recover();
  expect((await service.get(id)).status).toBe("waiting_user");
});

test("a lost cancellation acknowledgement retries the same run after success", async () => {
  const { id } = await setup();
  await new Outbox(pool).submit(id, "message", { text: "继续分析" });
  let calls = 0,
    failAck = true;
  const wrapped = {
    query: pool.query.bind(pool),
    connect: async () => {
      const db = await pool.connect();
      return {
        release: () => db.release(),
        query: async (sql: string, params?: any[]) => {
          if (
            sql.startsWith("INSERT INTO outbox_receipts") &&
            params?.[1] === "runtime-cancel" &&
            failAck
          ) {
            failAck = false;
            throw Error("ack connection lost");
          }
          return db.query(sql, params);
        },
      };
    },
  } as unknown as Pool;
  const processor = new InputProcessor(wrapped, board, async () => {
    calls++;
  });
  await expect(processor.drain(id)).rejects.toThrow("ack connection lost");
  expect(await new Outbox(pool).pendingCancellations(id)).toHaveLength(1);
  await processor.drain(id);
  await processor.drain(id);
  expect(calls).toBe(2);
  expect(await new Outbox(pool).pendingCancellations(id)).toHaveLength(0);
});

test.each([
  ["zh-CN-v1", "材料记载请求超时", "completed"],
  ["demo-legacy", "This is a demo observation", "completed"],
  ["demo-legacy", "Current environment is production", "waiting_user"],
] as const)(
  "root recovery contract %s with %s",
  async (contract, text, status) => {
    const { id, log, service } = await setup();
    const run = (
      await pool.query("SELECT run_id FROM investigations WHERE id=$1", [id])
    ).rows[0].run_id;
    await pool.query(
      "UPDATE investigations SET status='running',report=NULL WHERE id=$1",
      [id],
    );
    await pool.query(
      "INSERT INTO investigation_sessions(session_id,investigation_id,scope_revision,scope_snapshot,run_id,material_ids) VALUES($1,$1,1,$2,$3,$4)",
      [id, scope, run, [log.id]],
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
    await new StartupRecovery(
      pool,
      async () => ({ state: "completed", report: report(log.ref, text) }),
      contract,
    ).recover();
    expect((await service.get(id)).status).toBe(status);
  },
);

test.each([
  ["材料记载请求超时", false, "completed"],
  ["当前环境为 production，材料记载超时", false, "unknown"],
  ["This is an English report", false, "unknown"],
  ["材料记载调用下游", true, "unknown"],
] as const)(
  "task session recovery applies source and presentation checks: %s",
  async (text, crossRole, state) => {
    const { readTaskRecovery } = await import(
      "../../packages/investigation/src/tasks/dsh-recovery"
    );
    const { materialFingerprint } = await import(
      "../../packages/investigation/src/tasks/report-contract"
    );
    const { id, log, code } = await setup();
    const run = (
      await pool.query("SELECT run_id FROM investigations WHERE id=$1", [id])
    ).rows[0].run_id;
    await pool.query(
      "UPDATE investigations SET status='running',material_ids=$2 WHERE id=$1",
      [id, [log.id, code.id]],
    );
    const taskId = await board.enqueueTask({
      investigationId: id,
      role: "log",
      scopeRevision: 1,
      dependsOn: [],
      key:
        "log:1:" +
        materialFingerprint([
          {
            id: log.id,
            name: "old.log",
            kind: "log",
            preview: "",
            ref: log.ref,
          },
        ]),
    });
    const lease = await board.claimTask(taskId, "log");
    await pool.query(
      "INSERT INTO investigation_sessions(session_id,investigation_id,task_id,attempt_id,scope_revision,scope_snapshot,run_id,material_ids) VALUES($1,$2,$3,$4,1,$5,$6,$7)",
      [taskId, id, taskId, lease.attemptId, scope, run, [log.id]],
    );
    const ledger = new BudgetLedger(pool);
    await ledger.reserve({
      scope: { investigationId: id },
      attemptId: "task-charge",
      maximum: { currency: "CNY", units: 20n },
      kind: "investigation",
      quote: { sessionId: taskId },
    });
    await ledger.claimDispatch("task-charge");
    await ledger.settle("task-charge", { currency: "CNY", units: 10n });
    const ctx = {
      sessionPersistence: {
        open: async () => ({
          read: async () => ({
            events: [
              {
                type: "assistant/message",
                data: {
                  message: {
                    content: [
                      {
                        type: "text",
                        text: JSON.stringify(
                          report(crossRole ? code.ref : log.ref, text),
                        ),
                      },
                    ],
                  },
                },
              },
              { type: "turn/end", data: { reason: { kind: "completed" } } },
            ],
          }),
          close: async () => {},
        }),
      },
    };
    const task = (await board.list(id))[0];
    expect((await readTaskRecovery(ctx as any, pool, store, task)).state).toBe(
      state,
    );
  },
);
