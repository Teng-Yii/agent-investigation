import { afterAll, beforeAll, expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { MaterialStore } from "../../packages/investigation/src/materials/store";
import { InvestigationService } from "../../packages/investigation/src/investigation/service";
import { BudgetLedger } from "../../packages/investigation/src/budget/ledger";
import { TaskBoard } from "../../packages/investigation/src/tasks/board";
import {
  materialFingerprint,
  materialInputs,
} from "../../packages/investigation/src/tasks/report-contract";
import { StartupRecovery } from "../../packages/investigation/src/tasks/startup-recovery";
import { readTaskRecovery } from "../../packages/investigation/src/tasks/dsh-recovery";
import { DshInvestigationRunner } from "../../packages/investigation/src/runtime/investigation-runner";
import { inspectSession } from "../../packages/investigation/src/runtime/session-recovery";
import { citationReviewPrompt } from "../../packages/investigation/src/report/citation-review";
import {
  renderTaskBrief,
  taskOutputContract,
} from "../../packages/investigation/src/tasks/brief";
import type {
  InvestigationInput,
  Report,
} from "../../packages/investigation/src/investigation/types";

const schema = "citation_recovery_" + randomUUID().replaceAll("-", "");
const connectionString =
  "postgres://postgres@127.0.0.1:55439/investigation_test";
const admin = new Pool({ connectionString });
const pool = new Pool({
  connectionString,
  options: `-c search_path=${schema},public`,
});
beforeAll(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`);
  await applyAllMigrations(pool);
});
afterAll(async () => {
  await pool.end();
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin.end();
});

type Failure = "invalid-hash" | "invalid-range" | "worker-contract";
type Consumer = "runner" | "startup" | "task";
async function fixture(
  failure: Failure,
  consumer: Consumer,
  draftFailure?: "source" | "presentation" | "worker",
) {
  const store = new MaterialStore(pool);
  const board = new TaskBoard(pool);
  const scope = {
    project: "citation-recovery-" + randomUUID(),
    environment: "test",
    version: "v1",
    timeStart: "2026-11-17T00:00:00Z",
    timeEnd: "2026-11-17T01:00:00Z",
    revision: 1,
  };
  const files = [
    await store.save("pool.conf", "pool.max = 2", scope, "code"),
    await store.save("request.conf", "timeout = 4000", scope, "code"),
  ];
  const service = new InvestigationService(pool, store, async () => {
    throw Error("Recovery must not dispatch a model");
  });
  const id = await service.createInvestigation(
    scope,
    files.map((m) => m.id),
    { currency: "CNY", units: 100000n },
  );
  const runId = randomUUID();
  await pool.query(
    "UPDATE investigations SET status='running',run_id=$2 WHERE id=$1",
    [id, runId],
  );
  const worker = failure === "worker-contract" || consumer === "task";
  const input: InvestigationInput = {
    id,
    runId,
    scope,
    question: "核对连接池配置",
    materials: materialInputs(
      await Promise.all(files.map((m) => store.get(m.id))),
    ),
    citationReviewPolicy: "per-claim-v1",
    ...(worker ? { role: "code" } : {}),
  };
  if (consumer === "task" || (consumer === "startup" && worker)) {
    input.taskId = await board.enqueueTask({
      investigationId: id,
      role: "code",
      scopeRevision: 1,
      dependsOn: [],
      key: "code:1:" + materialFingerprint(input.materials),
    });
    input.attemptId = (await board.claimTask(input.taskId, "code")).attemptId;
  }
  const sessionId = input.taskId
    ? `task-${input.taskId}-${input.attemptId}`
    : `investigation-${id}-r1`;
  await pool.query(
    "INSERT INTO investigation_sessions(session_id,investigation_id,task_id,attempt_id,scope_revision,scope_snapshot,run_id,material_ids) VALUES($1,$2,$3,$4,1,$5,$6,$7)",
    [
      sessionId,
      id,
      input.taskId ?? null,
      input.attemptId ?? null,
      scope,
      runId,
      files.map((m) => m.id),
    ],
  );
  const ledger = new BudgetLedger(pool);
  for (let i = 0; i < 2; i++) {
    const attemptId = randomUUID();
    await ledger.reserve({
      scope: { investigationId: id },
      attemptId,
      kind: "investigation",
      maximum: { currency: "CNY", units: 100n },
      quote: { sessionId },
    });
    await ledger.claimDispatch(attemptId);
    await ledger.settle(attemptId, { currency: "CNY", units: 10n });
  }
  const draft: Report = {
    facts: [{ text: "代码配置连接池上限为 2", evidence: [files[0].ref] }],
    hypotheses: [
      {
        text: "较小连接池可能导致请求等待，仍需运行日志核对",
        evidence: files.map((m) => m.ref),
      },
    ],
    conflicts: [],
    missing: [],
    nextChecks: [],
  };
  if (draftFailure === "source")
    draft.hypotheses[0].evidence[0] = {
      ...draft.hypotheses[0].evidence[0],
      hash: "0".repeat(64),
    };
  if (draftFailure === "presentation")
    draft.hypotheses[0].text = "This is an unsupported English hypothesis";
  if (draftFailure === "worker") draft.hypothesisReviews = [];
  const revised = structuredClone(draft);
  if (failure === "invalid-hash")
    revised.hypotheses[0].evidence[0].hash = "0".repeat(64);
  if (failure === "invalid-range")
    revised.hypotheses[0].evidence[0].endLine = 999;
  if (failure === "worker-contract") revised.hypothesisReviews = [];
  const user = (text: string) => ({
    type: "user/message",
    data: { source: { kind: "user" }, content: [{ type: "text", text }] },
  });
  const turn = (report: Report) => [
    { type: "turn/start", data: {} },
    {
      type: "assistant/message",
      data: {
        message: { content: [{ type: "text", text: JSON.stringify(report) }] },
      },
    },
    { type: "turn/end", data: { reason: { kind: "completed" } } },
  ];
  // Corrupted saved drafts exercise recovery validation; the ordinary fixture
  // obtains exact excerpts from the real MaterialStore.
  const reviewPrompt = await citationReviewPrompt(
    draft,
    (ref) =>
      store.readEvidence(
        draftFailure === "source"
          ? {
              ...ref,
              hash: files.find((m) => m.id === ref.materialId)!.ref.hash,
            }
          : ref,
      ),
    files.map((m) => m.id),
    taskOutputContract(input),
  );
  const events = [
    user(renderTaskBrief(input)),
    ...turn(draft),
    user(reviewPrompt!),
    ...turn(revised),
  ];
  const ctx = {
    sessionPersistence: {
      open: async () => ({
        read: async () => ({ events }),
        close: async () => {},
      }),
    },
    agents: {
      create: async () => {
        throw Error("Recovery must not dispatch a model");
      },
    },
  } as any;
  return { id, input, store, service, board, ctx, draft, sessionId };
}

test.each(["source", "presentation", "worker"] as const)(
  "task recovery revalidates the fallback draft's %s contract",
  async (failure) => {
    const f = await fixture("invalid-range", "task", failure);
    const result = await readTaskRecovery(
      f.ctx,
      pool,
      f.store,
      (await f.board.list(f.id))[0],
    );
    expect(result.state).toBe("unknown");
    await pool.query("UPDATE investigations SET status='partial' WHERE id=$1", [
      f.id,
    ]);
  },
);

test.each(["unknown-fee", "cancelled", "revision"] as const)(
  "bound citation draft cannot bypass %s recovery protection",
  async (guard) => {
    const f = await fixture("invalid-hash", "task");
    if (guard === "unknown-fee")
      await pool.query(
        "UPDATE budget_attempts SET status='unknown' WHERE account_id=$1",
        [f.id],
      );
    if (guard === "cancelled")
      await pool.query(
        "UPDATE investigations SET status='cancelled' WHERE id=$1",
        [f.id],
      );
    if (guard === "revision")
      await pool.query(
        "UPDATE investigations SET scope=jsonb_set(scope,'{revision}','2') WHERE id=$1",
        [f.id],
      );
    const result = await readTaskRecovery(
      f.ctx,
      pool,
      f.store,
      (await f.board.list(f.id))[0],
    );
    expect(result.state).toBe("unknown");
    await pool.query(
      "UPDATE investigations SET status='partial' WHERE id=$1 AND status<>'cancelled'",
      [f.id],
    );
  },
);

// Losing the bound candidate after full validation rejects the second turn is
// the regression: every consumer must recover the original, explicitly unreviewed draft.
for (const consumer of ["runner", "startup", "task"] as const) {
  test.each(["invalid-hash", "invalid-range", "worker-contract"] as const)(
    `${consumer} recovery keeps the bound draft after %s self-review`,
    async (failure) => {
      const f = await fixture(failure, consumer);
      let report: Report;
      if (consumer === "runner") {
        report = await new DshInvestigationRunner(f.ctx, pool, f.store, {
          provider: "unused",
          model: "unused",
        }).run(f.input);
      } else if (consumer === "startup") {
        await new StartupRecovery(pool, (id) =>
          inspectSession(f.ctx, id),
        ).recover();
        const result = await f.service.get(f.id);
        expect(result.status).toBe("partial");
        report = result.report;
      } else {
        const result = await readTaskRecovery(
          f.ctx,
          pool,
          f.store,
          (await f.board.list(f.id))[0],
        );
        expect(result.state).toBe("completed");
        if (result.state !== "completed")
          throw Error("Expected recovered task");
        report = result.artifact.report!;
      }
      expect(
        report.hypotheses.map((c) => ({ text: c.text, evidence: c.evidence })),
      ).toEqual(f.draft.hypotheses);
      expect(
        [
          ...report.missing,
          ...(report.localNotes ?? []).flatMap((n) => n.missing),
        ].join(" "),
      ).toContain("引用自检未完成");
      expect(report.hypothesisReviews).toBeUndefined();
      expect(
        (
          await pool.query(
            "SELECT count(*)::int AS count FROM budget_attempts WHERE account_id=$1",
            [f.id],
          )
        ).rows[0].count,
      ).toBe(2);
      await pool.query(
        "UPDATE investigations SET status='partial' WHERE id=$1",
        [f.id],
      );
    },
  );
}
