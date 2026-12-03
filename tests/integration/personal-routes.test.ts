import { beforeAll, afterAll, test, expect } from "vitest";
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { TeamRoutes } from "../../packages/investigation/src/team/routes.js";
import type { InvestigationInput } from "../../packages/investigation/src/investigation/types.js";
import { MemoryDependencies } from "../../packages/investigation/src/memory/dependencies.js";

const schema = "personal_routes_" + randomUUID().replaceAll("-", "");
const admin = new Pool({
  connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
});
const pool = new Pool({
  connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
  options: `-c search_path=${schema},public`,
});
const actor = randomUUID(),
  outsider = randomUUID();
let project: string, period: string;
const inputs: InvestigationInput[] = [];
const runner = {
  modelMode: "demo" as const,
  cancel: async () => {},
  run: async (input: InvestigationInput) => {
    inputs.push(input);
    return {
      facts: input.materials.length
        ? [
            {
              text: "当前材料包含一个请求记录",
              evidence: [input.materials[0].ref],
            },
          ]
        : [],
      hypotheses: [],
      conflicts: [],
      missing: ["待补充运行观测"],
      nextChecks: [],
    };
  },
};
const routes = new TeamRoutes(pool, runner, "demo");
let completed: { incidentId: string; runId: string; revision: number };
const call = (
  path: string,
  data?: Record<string, unknown>,
  who = actor,
  query = "",
) =>
  routes.handle(
    who,
    path,
    data ? "POST" : "GET",
    data ?? {},
    new URLSearchParams(query),
  );
beforeAll(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`);
  await applyAllMigrations(pool);
  for (const id of [actor, outsider])
    await pool.query(
      "INSERT INTO team_users(id,username,display_name,password_hash,is_admin) VALUES($1::uuid,$1::text,'fixture','not-a-login-hash',$2)",
      [id, id === actor],
    );
  const state = (await call("personal/workspace", {})) as any;
  project = state.projectId;
  period = state.demoPeriod;
});
afterAll(async () => {
  await routes.investigations.close();
  await routes.sources.close();
  await pool.end();
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin.end();
});

test("personal entry starts a persisted investigation with scoped basis, memory and collaboration flags", async () => {
  const draft = (await call("personal/drafts", {
    projectId: project,
    requestKey: randomUUID(),
    question: "调查记录",
    environment: "local",
    version: "v1",
    timeStart: "2026-11-17T00:00:00Z",
  })) as any;
  const basis = (await call("personal/basis", {
    projectId: project,
    environment: "local",
    name: "服务说明",
    content: "这是架构背景，不代表当前服务状态。",
    kind: "context",
    enabled: true,
  })) as any;
  const uploaded = (await call(`incidents/${draft.id}/materials`, {
    name: "request.log",
    content: "request=1 duration_ms=20",
    kind: "log",
    source: "synthetic",
    timeEnd: "2026-11-17T01:00:00Z",
  })) as any;
  const key = randomUUID();
  const payload = {
    incidentId: draft.id,
    requestKey: key,
    question: "调查记录",
    materialIds: [uploaded.id],
    sourceIds: [],
    basis: [{ id: basis.id, revision: basis.revision }],
    period,
    budgetUnits: "100000",
    memoryEnabled: true,
    cooperationEnabled: true,
  };
  const started = (await call("personal/investigations", payload)) as any;
  for (let i = 0; i < 50 && !inputs.length; i++)
    await new Promise((r) => setTimeout(r, 10));
  expect(inputs[0]).toMatchObject({
    memoryEnabled: true,
    cooperationEnabled: true,
  });
  expect(inputs[0].materials).toHaveLength(2);
  for (let i = 0; i < 50; i++) {
    const s = (
      await pool.query("SELECT status FROM investigations WHERE id=$1", [
        started.id,
      ])
    ).rows[0].status;
    if (!["queued", "running"].includes(s)) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  expect(await call("personal/investigations", payload)).toEqual(started);
  const detail = (await call(
    `incidents/${draft.id}/investigations/${started.id}`,
  )) as any;
  expect(detail.question).toBe("调查记录");
  expect(detail.selectedMaterialIds).toHaveLength(2);
  expect(detail.history.length).toBeGreaterThan(0);
  completed = {
    incidentId: draft.id,
    runId: started.id,
    revision: detail.scope.revision,
  };
  expect(
    await call(
      "personal/tasks",
      undefined,
      actor,
      `incidentId=${draft.id}&investigationId=${started.id}`,
    ),
  ).toEqual([]);
  await expect(
    call(
      "personal/tasks",
      undefined,
      outsider,
      `incidentId=${draft.id}&investigationId=${started.id}`,
    ),
  ).rejects.toThrow();
  const history = (await call(
    "personal/history",
    undefined,
    actor,
    `projectId=${project}`,
  )) as any[];
  expect(history.find((r) => r.id === draft.id).investigation_id).toBe(
    started.id,
  );
});

test("synthetic authorization cannot be reused by a real-mode runner", async () => {
  const realRoutes = new TeamRoutes(
    pool,
    { ...runner, modelMode: "real" },
    "real",
  );
  try {
    const draft = (await call("personal/drafts", {
      projectId: project,
      requestKey: randomUUID(),
      question: "隔离检查",
      environment: "local",
      version: "v1",
      timeStart: "2026-11-17T00:00:00Z",
    })) as any;
    const m = (await call(`incidents/${draft.id}/materials`, {
      name: "x.log",
      content: "synthetic",
      kind: "log",
      source: "synthetic",
      timeEnd: "2026-11-17T01:00:00Z",
    })) as any;
    await expect(
      realRoutes.handle(
        actor,
        "personal/investigations",
        "POST",
        {
          incidentId: draft.id,
          requestKey: randomUUID(),
          question: "隔离检查",
          materialIds: [m.id],
          sourceIds: [],
          basis: [],
          period,
          budgetUnits: "10000",
          memoryEnabled: true,
          cooperationEnabled: true,
        },
        new URLSearchParams(),
      ),
    ).rejects.toThrow(/模拟周期/);
    await expect(
      realRoutes.investigations.resume(
        actor,
        completed.incidentId,
        completed.runId,
        {
          requestKey: randomUUID(),
          revision: completed.revision,
          text: "不可用模拟授权调用真实模型",
          materialIds: [],
          timeBudgetMs: 1000,
        },
      ),
    ).rejects.toThrow(/模拟周期/);
  } finally {
    await realRoutes.investigations.close();
    await realRoutes.sources.close();
  }
});

test("personal source selection requires operator-visible revisions and rejects stale binding before launch", async () => {
  const draft = (await call("personal/drafts", {
    projectId: project,
    requestKey: randomUUID(),
    question: "来源版本检查",
    environment: "local",
    version: "v1",
    timeStart: "2026-11-17T00:00:00Z",
  })) as any;
  const source = await routes.sources.save(actor, project, {
    name: "fixture",
    environment: "local",
    enabled: true,
    config: {
      kind: "mcp",
      url: "http://127.0.0.1:49999/mcp",
      allowedTools: ["read"],
    },
  });
  const payload = {
    incidentId: draft.id,
    requestKey: randomUUID(),
    question: "来源版本检查",
    materialIds: [],
    sourceIds: [source.id],
    basis: [],
    period,
    budgetUnits: "10000",
    memoryEnabled: true,
    cooperationEnabled: true,
  };
  await expect(call("personal/investigations", payload)).rejects.toThrow(
    /版本/,
  );
  await routes.sources.save(actor, project, {
    id: source.id,
    revision: source.revision,
    name: "changed",
    environment: "local",
    enabled: true,
    config: {
      kind: "mcp",
      url: "http://127.0.0.1:49999/mcp",
      allowedTools: ["read"],
    },
  });
  await expect(
    call("personal/investigations", {
      ...payload,
      sourceBindings: [{ id: source.id, revision: source.revision }],
    }),
  ).rejects.toThrow(/配置已变化/);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM incident_investigations WHERE incident_id=$1",
        [draft.id],
      )
    ).rows[0].n,
  ).toBe(0);
});

test("question-only personal investigation reaches the Agent for memory discovery without inventing evidence", async () => {
  const draft = (await call("personal/drafts", {
    projectId: project,
    requestKey: randomUUID(),
    question: "以前查过这种问题吗",
    environment: "local",
    version: "v1",
    timeStart: "2026-11-17T00:00:00Z",
  })) as any;
  const result = (await call("personal/investigations", {
    incidentId: draft.id,
    requestKey: randomUUID(),
    question: "以前查过这种问题吗",
    materialIds: [],
    sourceIds: [],
    basis: [],
    period,
    budgetUnits: "10000",
    memoryEnabled: true,
    cooperationEnabled: true,
  })) as any;
  for (let i = 0; i < 50 && !inputs.some((v) => v.id === result.id); i++)
    await new Promise((r) => setTimeout(r, 10));
  expect(inputs.find((v) => v.id === result.id)).toMatchObject({
    materials: [],
    memoryEnabled: true,
  });
});

test("personal demo cannot consume a real-designated or another owner synthetic budget", async () => {
  const draft = (await call("personal/drafts", {
    projectId: project,
    requestKey: randomUUID(),
    question: "预算隔离",
    environment: "local",
    version: "v1",
    timeStart: "2026-11-17T00:00:00Z",
  })) as any;
  const other = randomUUID();
  await pool.query(
    "INSERT INTO team_users(id,username,display_name,password_hash,is_admin) VALUES($1::uuid,$1::text,'other','not-a-login-hash',true)",
    [other],
  );
  const otherState = (await call("personal/workspace", {}, other)) as any;
  const ordinary = "ordinary-" + randomUUID();
  await call("budget", {
    period: ordinary,
    limitUnits: "100000",
    maxCalls: 10,
  });
  for (const target of [ordinary, otherState.demoPeriod])
    await expect(
      call("personal/investigations", {
        incidentId: draft.id,
        requestKey: randomUUID(),
        question: "预算隔离",
        materialIds: [],
        sourceIds: [],
        basis: [],
        period: target,
        budgetUnits: "10000",
        memoryEnabled: true,
        cooperationEnabled: true,
      }),
    ).rejects.toThrow(/模拟周期|本人的/);
});

test("withdrawn memory hides dependent historical reports and is not injected into continued analysis", async () => {
  const prepared = (await call("personal/memory/prepare", {
    investigationId: completed.runId,
  })) as any;
  await call("personal/memory/confirm", {
    investigationId: completed.runId,
    view: prepared.view,
    verifiedOutcome: "经人工核对的合成经验，用于验证撤回依赖",
  });
  const records = (await call(
    "personal/memory",
    undefined,
    actor,
    `projectId=${project}&environment=local`,
  )) as any[];
  const remembered = records.find((r) => r.id === prepared.record.id);
  const draft = (await call("personal/drafts", {
    projectId: project,
    requestKey: randomUUID(),
    question: "依赖历史的合成调查",
    environment: "local",
    version: "v1",
    timeStart: "2026-11-17T00:00:00Z",
  })) as any;
  const m = (await call(`incidents/${draft.id}/materials`, {
    name: "current.log",
    content: "当前观测",
    kind: "log",
    source: "synthetic",
    timeEnd: "2026-11-17T01:00:00Z",
  })) as any;
  const started = (await call("personal/investigations", {
    incidentId: draft.id,
    requestKey: randomUUID(),
    question: "依赖历史的合成调查",
    materialIds: [m.id],
    sourceIds: [],
    basis: [],
    period,
    budgetUnits: "100000",
    memoryEnabled: true,
    cooperationEnabled: true,
  })) as any;
  let row: any;
  for (let i = 0; i < 50; i++) {
    row = (
      await pool.query("SELECT * FROM investigations WHERE id=$1", [started.id])
    ).rows[0];
    if (!["queued", "running"].includes(row.status)) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  const session = "synthetic-consumer-" + randomUUID();
  await pool.query(
    "INSERT INTO investigation_sessions(session_id,investigation_id,scope_revision,scope_snapshot,material_ids,run_id) VALUES($1,$2,$3,$4::jsonb,$5::uuid[],$6)",
    [
      session,
      started.id,
      row.scope.revision,
      JSON.stringify(row.scope),
      row.material_ids,
      row.run_id,
    ],
  );
  await new MemoryDependencies(pool).record(session, [
    { id: remembered.id, revision: remembered.revision },
  ]);
  await call("personal/memory/retract", {
    projectId: project,
    environment: "local",
    id: remembered.id,
    revision: remembered.revision,
    reason: "该合成经验不应继续使用",
  });
  const detail = (await call(
    `incidents/${draft.id}/investigations/${started.id}`,
  )) as any;
  expect(detail.history[0].sourceAvailable).toBe(false);
  expect(detail.status).toBe("waiting_user");
  expect(detail.report.missing).toContain(
    "已引用的历史经验已撤回或变更，请重新核实",
  );
  await routes.investigations.resume(actor, draft.id, started.id, {
    requestKey: randomUUID(),
    revision: detail.scope.revision,
    text: "重新核对当前证据",
    materialIds: [],
    timeBudgetMs: 1000,
  });
  for (
    let i = 0;
    i < 50 && inputs.filter((v) => v.id === started.id).length < 2;
    i++
  )
    await new Promise((r) => setTimeout(r, 10));
  expect(
    inputs.filter((v) => v.id === started.id).at(-1)?.previousReport,
  ).toBeUndefined();
});
