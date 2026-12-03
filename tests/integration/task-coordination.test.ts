import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { beforeAll, beforeEach, afterAll, test, expect } from "vitest";
import { Pool } from "pg";
import { TaskBoard } from "../../packages/investigation/src/tasks/board";
import { MaterialStore } from "../../packages/investigation/src/materials/store";
import { InvestigationService } from "../../packages/investigation/src/investigation/service";
import type {
  Scope,
  Report,
} from "../../packages/investigation/src/investigation/types";
const pool = new Pool({
  connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
  max: 8,
});
let now = 1000;
const board = new TaskBoard(pool, () => now);
let inv: string;
const scope: Scope = {
  project: "fixture",
  environment: "test",
  version: "v42",
  timeStart: "2026-11-11T00:00:00Z",
  timeEnd: "2026-11-11T01:00:00Z",
  revision: 1,
};
const materialStore = new MaterialStore(pool);
beforeAll(async () => {
  await applyAllMigrations(pool);
});
beforeEach(async () => {
  now = 1000;
  await pool.query("TRUNCATE materials,budget_accounts CASCADE");
  const service = new InvestigationService(pool, materialStore, async () => {
    throw new Error("unused");
  });
  inv = await service.createInvestigation(scope, [], {
    currency: "CNY",
    units: 100000n,
  });
});
afterAll(() => pool.end());
const task = (role: "code" | "log" | "history" = "log", key?: string) =>
  board.enqueueTask({
    investigationId: inv,
    role,
    scopeRevision: 1,
    dependsOn: [],
    key,
  });
test("only one lease may claim the same task", async () => {
  const id = await task();
  const results = await Promise.allSettled([
    board.claimTask(id, "one"),
    board.claimTask(id, "two"),
  ]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
});
test("at most two tasks run concurrently in one investigation", async () => {
  const ids = await Promise.all([task("code"), task("log"), task("history")]);
  const results = await Promise.allSettled(
    ids.map((id, i) => board.claimTask(id, String(i))),
  );
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
});
test("scope correction invalidates late logs but retains completed independent code", async () => {
  const code = await board.enqueueTask({
    investigationId: inv,
    role: "code",
    scopeRevision: 1,
    dependsOn: [],
    scopeDependencies: ["project", "version"],
  });
  const log = await task();
  const c = await board.claimTask(code, "code"),
    l = await board.claimTask(log, "log");
  await board.acceptArtifact(c, {
    taskId: code,
    attemptId: c.attemptId,
    scopeRevision: 1,
    claims: [],
    evidence: [],
    openQuestions: [],
  });
  await board.reviseScope(inv, {
    ...scope,
    environment: "production",
    revision: 2,
  });
  expect(
    await board.acceptArtifact(l, {
      taskId: log,
      attemptId: l.attemptId,
      scopeRevision: 1,
      claims: [],
      evidence: [],
      openQuestions: [],
    }),
  ).toBe("stale");
  const rows = await pool.query(
    "SELECT id,status,scope_revision FROM tasks WHERE investigation_id=$1",
    [inv],
  );
  expect(rows.rows.find((r) => r.id === code).status).toBe("succeeded");
  expect(rows.rows.find((r) => r.id === code).scope_revision).toBe(2);
  expect(rows.rows.find((r) => r.id === log).status).toBe("invalidated");
});
test("lease expiry requires reconciliation rather than blind redispatch", async () => {
  const id = await task();
  const lease = await board.claimTask(id, "first");
  now = lease.expiry + 1;
  await expect(board.claimTask(id, "second")).rejects.toThrow("reconciliation");
  expect(
    await board.acceptArtifact(lease, {
      taskId: id,
      attemptId: lease.attemptId,
      scopeRevision: 1,
      claims: [],
      evidence: [],
      openQuestions: [],
    }),
  ).toBe("stale");
});
test("stable enqueue key does not create duplicate work", async () => {
  const first = await task("log", "event-1"),
    second = await task("log", "event-1");
  expect(first).toBe(second);
  expect(
    (await pool.query("SELECT count(*)::int AS n FROM tasks")).rows[0].n,
  ).toBe(1);
});
test("a dependency must finish before its dependent task can run", async () => {
  const first = await task();
  const second = await board.enqueueTask({
    investigationId: inv,
    role: "history",
    scopeRevision: 1,
    dependsOn: [first],
  });
  await expect(board.claimTask(second, "worker")).rejects.toThrow(
    "dependencies",
  );
});
test("cancelled investigation rejects new tasks and late completion", async () => {
  const id = await task();
  const lease = await board.claimTask(id, "worker");
  await board.cancel(inv);
  await expect(task()).rejects.toThrow("cancelled");
  expect(
    await board.acceptArtifact(lease, {
      taskId: id,
      attemptId: lease.attemptId,
      scopeRevision: 1,
      claims: [],
      evidence: [],
      openQuestions: [],
    }),
  ).toBe("stale");
  expect(
    (await pool.query("SELECT closed FROM budget_accounts WHERE id=$1", [inv]))
      .rows[0].closed,
  ).toBe(true);
});
test("late single-agent report cannot overwrite a corrected scope", async () => {
  const item = await materialStore.save("app.log", "timeout", scope);
  let release!: (report: Report) => void;
  let entered!: () => void;
  const started = new Promise<void>((r) => {
    entered = r;
  });
  const service = new InvestigationService(pool, materialStore, async () => {
    entered();
    return new Promise<Report>((r) => {
      release = r;
    });
  });
  const id = await service.createInvestigation(scope, [item.id], {
    currency: "CNY",
    units: 10000n,
  });
  const run = service.run(id);
  await started;
  await board.reviseScope(id, {
    ...scope,
    environment: "production",
    revision: 2,
  });
  release({
    facts: [{ text: "old", evidence: [item.ref] }],
    hypotheses: [],
    conflicts: [],
    missing: [],
    nextChecks: [],
  });
  expect((await run).status).toBe("queued");
  expect((await service.get(id)).report.facts).toHaveLength(0);
  expect(
    (
      await pool.query(
        "SELECT status FROM investigation_report_history WHERE investigation_id=$1 AND scope_revision=1",
        [id],
      )
    ).rows[0]?.status,
  ).toBe("stale");
});
test("simple material uses one agent without artificial role splitting", async () => {
  const { CooperativeRunner } = await import(
    "../../packages/investigation/src/tasks/coordinator"
  );
  const item = await materialStore.save("app.log", "timeout", scope);
  let calls = 0;
  const run = new CooperativeRunner(pool, board, async () => {
    calls++;
    return {
      facts: [{ text: "timeout", evidence: [item.ref] }],
      hypotheses: [],
      conflicts: [],
      missing: [],
      nextChecks: [],
    };
  });
  await run.run({
    id: inv,
    scope,
    materials: [
      {
        id: item.id,
        name: "app.log",
        ref: item.ref,
        preview: "timeout",
        kind: "log",
      },
    ],
  });
  expect(calls).toBe(1);
  expect(await board.list(inv)).toHaveLength(0);
});
test("code and logs produce separate artifacts and unresolved conflicts are not voted away", async () => {
  const { CooperativeRunner } = await import(
    "../../packages/investigation/src/tasks/coordinator"
  );
  const code = await materialStore.save(
      "change.diff",
      "transaction around downstream",
      scope,
      "code",
    ),
    log = await materialStore.save("app.log", "timeout", scope);
  let calls = 0;
  const run = new CooperativeRunner(pool, board, async (input) => {
    calls++;
    return {
      facts: [{ text: "observation", evidence: [input.materials[0].ref] }],
      hypotheses: [],
      conflicts: ["cause remains ambiguous"],
      missing: [],
      nextChecks: ["need more evidence"],
    };
  });
  const result = await run.run({
    id: inv,
    scope,
    materials: [
      {
        id: code.id,
        name: "change.diff",
        ref: code.ref,
        preview: "transaction",
        kind: "code",
      },
      {
        id: log.id,
        name: "app.log",
        ref: log.ref,
        preview: "timeout",
        kind: "log",
      },
    ],
  });
  expect(
    (await board.list(inv)).filter((t) => t.status === "succeeded"),
  ).toHaveLength(2);
  expect(calls).toBe(3);
  expect(result.localNotes?.flatMap((n) => n.conflicts ?? [])).toContain(
    "cause remains ambiguous",
  );
  expect(result.missing.join(" ")).toContain("冲突");
});

test("new citation alone does not erase unresolved conflict or role-local notes", async () => {
  const { CooperativeRunner } = await import(
    "../../packages/investigation/src/tasks/coordinator"
  );
  const code = await materialStore.save(
      "change.diff",
      "old\nnew evidence",
      scope,
      "code",
    ),
    log = await materialStore.save("current.log", "timing", scope);
  const run = new CooperativeRunner(pool, board, async (input) => ({
    facts: [
      {
        text: "观察",
        evidence: [
          input.role === "coordinator"
            ? { ...code.ref, startLine: 2, endLine: 2 }
            : { ...input.materials[0].ref, endLine: 1 },
        ],
      },
    ],
    hypotheses: [],
    conflicts: input.role === "coordinator" ? [] : ["冲突"],
    missing:
      input.role === "coordinator"
        ? []
        : [input.role === "code" ? "本角色未分配日志" : "本角色未分配代码"],
    nextChecks: [],
  }));
  const result = await run.run({
    id: inv,
    scope,
    materials: [
      {
        id: code.id,
        name: "change.diff",
        ref: code.ref,
        preview: "",
        kind: "code",
      },
      {
        id: log.id,
        name: "current.log",
        ref: log.ref,
        preview: "",
        kind: "log",
      },
    ],
  });
  expect(result.conflicts).not.toContain("冲突");
  expect(result.localNotes?.flatMap((n) => n.conflicts ?? [])).toContain(
    "冲突",
  );
  expect(result.inquiry?.state).toBe("incomplete");
  expect(result.localNotes).toHaveLength(2);
  expect(result.localNotes?.[0].missing).toContain("本角色未分配日志");
});

test("two workers without self-reported conflicts still receive one quoted cross-source review", async () => {
  const { CooperativeRunner } = await import(
    "../../packages/investigation/src/tasks/coordinator"
  );
  const code = await materialStore.save(
      "change.diff",
      "timeout=4000",
      scope,
      "code",
    ),
    log = await materialStore.save("current.log", "downstream=3400", scope);
  let calls = 0;
  const run = new CooperativeRunner(pool, board, async (input) => {
    calls++;
    if (input.role === "coordinator") {
      expect(input.reviewTargets).toHaveLength(2);
      return {
        facts: [],
        hypotheses: [],
        missing: [],
        conflicts: [],
        nextChecks: [],
        hypothesisReviews: input.reviewTargets!.map((t) => ({
          targetId: t.id,
          verdict: "unresolved",
          support: [
            {
              ref: t.evidence[0],
              quote: t.role === "code" ? "timeout=4000" : "downstream=3400",
            },
          ],
          against: [],
          nextCheck: "补充同请求的时序，不能直接推断因果",
        })),
      };
    }
    return {
      facts: [],
      hypotheses: [
        { text: "需要核对下游耗时解释", evidence: [input.materials[0].ref] },
      ],
      missing: ["该角色未分配另一类材料"],
      conflicts: [],
      nextChecks: [],
    };
  });
  const r = await run.run({
    id: inv,
    scope,
    question: "为什么超时",
    materials: [
      {
        id: code.id,
        name: "change.diff",
        ref: code.ref,
        preview: "",
        kind: "code",
      },
      {
        id: log.id,
        name: "current.log",
        ref: log.ref,
        preview: "",
        kind: "log",
      },
    ],
  });
  expect(calls).toBe(3);
  expect(r.inquiry?.state).toBe("reviewed");
  expect(r.hypothesisReviews).toHaveLength(2);
  expect(r.hypotheses).toHaveLength(2);
  expect(r.missing.join("")).toContain("未核实");
});

test("explicit no-review ablation preserves worker results without coordinator dispatch", async () => {
  const { CooperativeRunner } = await import(
    "../../packages/investigation/src/tasks/coordinator"
  );
  const code = await materialStore.save("c.diff", "code", scope, "code"),
    log = await materialStore.save("l.log", "log", scope);
  const roles: string[] = [];
  const run = new CooperativeRunner(pool, board, async (input) => {
    roles.push(input.role!);
    return {
      facts: [{ text: "观察", evidence: [input.materials[0].ref] }],
      hypotheses: [],
      conflicts: [],
      missing: [],
      nextChecks: [],
    };
  });
  const out = await run.run({
    id: inv,
    scope,
    reviewEnabled: false,
    materials: [
      { id: code.id, name: "c.diff", kind: "code", ref: code.ref, preview: "" },
      { id: log.id, name: "l.log", kind: "log", ref: log.ref, preview: "" },
    ],
  });
  expect(roles.sort()).toEqual(["code", "log"]);
  expect(out.facts).toHaveLength(2);
  expect(out.inquiry).toBeUndefined();
});
