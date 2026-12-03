import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { get as httpGet } from "node:http";
import { beforeAll, afterAll, test, expect } from "vitest";
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { TeamDirectory } from "../../packages/investigation/src/team/access";
import { IncidentService } from "../../packages/investigation/src/team/incidents";
const schema = "team_" + randomUUID().replaceAll("-", "");
const admin = new Pool({
  connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
});
const pool = new Pool({
  connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
  options: `-c search_path=${schema},public`,
});
const directory = new TeamDirectory(pool),
  incidents = new IncidentService(pool);
let owner: string, viewer: string, outsider: string, project: string;
beforeAll(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`);
  await applyAllMigrations(pool);
  for (const name of ["owner", "viewer", "outsider"]) {
    const id = randomUUID();
    await pool.query(
      "INSERT INTO team_users(id,username,display_name,password_hash,is_admin) VALUES($1,$2,$2,$3,$4)",
      [id, name, "disabled-fixture", name === "owner"],
    );
    if (name === "owner") owner = id;
    else if (name === "viewer") viewer = id;
    else outsider = id;
  }
  project = await directory.createProject(owner, "订单平台");
  await directory.setMember(owner, project, viewer, "viewer");
});
afterAll(async () => {
  await pool.end();
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin.end();
});
const input = () => ({
  title: "订单接口超时",
  impact: "部分订单请求超时",
  service: "orders",
  environment: "test",
  version: "v42",
  occurredAt: "2026-11-13T01:00:00Z",
  ownerId: owner,
  severity: "P2",
});
test("manual incident can be resolved and closed without model or known root cause, reopened with audit", async () => {
  const id = await incidents.create(owner, project, input());
  let row = await incidents.get(owner, id);
  expect(row.status).toBe("open");
  await incidents.transition(
    owner,
    id,
    row.revision,
    "in_progress",
    "开始处理",
  );
  const action = await incidents.addAction(owner, id, {
    kind: "mitigation",
    title: "回滚版本",
    ownerId: owner,
  });
  await incidents.completeAction(
    owner,
    id,
    action,
    "已回滚至 v41",
    "发布记录 #42",
  );
  row = await incidents.get(owner, id);
  await incidents.transition(
    owner,
    id,
    row.revision,
    "verifying",
    "观察错误率",
  );
  row = await incidents.get(owner, id);
  await incidents.transition(
    owner,
    id,
    row.revision,
    "resolved",
    "观察十分钟，错误率恢复至基线",
  );
  row = await incidents.get(owner, id);
  await incidents.saveRetrospective(owner, id, row.revision, {
    summary: "回滚后恢复",
    causeStatus: "unknown",
    cause: "仍待核实",
    lessons: "补充连接池指标",
  });
  row = await incidents.get(owner, id);
  await incidents.transition(owner, id, row.revision, "closed", "复盘已确认");
  row = await incidents.get(owner, id);
  expect(row.resolved_at).toBeTruthy();
  expect(row.retrospectives).toHaveLength(1);
  await incidents.transition(
    owner,
    id,
    row.revision,
    "in_progress",
    "问题复发",
  );
  expect(
    (await incidents.get(owner, id)).activities.some(
      (a: any) => a.kind === "status.closed",
    ),
  ).toBe(true);
});
test("project membership, readonly role and optimistic concurrency enforced", async () => {
  const id = await incidents.create(owner, project, input());
  await expect(incidents.get(outsider, id)).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await expect(
    incidents.transition(viewer, id, 1, "in_progress", "attempt"),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await incidents.transition(owner, id, 1, "in_progress", "开始");
  await expect(
    incidents.transition(owner, id, 1, "verifying", "过期"),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect((await incidents.get(owner, id)).status).toBe("in_progress");
});
test("cannot skip verification or close without retrospective; failed mutations do not append audit", async () => {
  const id = await incidents.create(owner, project, input());
  await expect(
    incidents.transition(owner, id, 1, "resolved", "猜测"),
  ).rejects.toMatchObject({ code: "INVALID_STATE" });
  const row = await incidents.get(owner, id);
  expect(row.revision).toBe(1);
  expect(row.activities).toHaveLength(1);
  await expect(
    incidents.create(owner, project, { ...input(), ownerId: outsider }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
});

test("local accounts store hashes, expire/revoke sessions and enforce disabled accounts", async () => {
  const { TeamAuth } = await import(
    "../../packages/investigation/src/team/auth"
  );
  const auth = new TeamAuth(pool);
  const id = await auth.createUser(
    owner,
    "alice",
    "Alice",
    "Synthetic-password-42",
  );
  const record = (
    await pool.query("SELECT password_hash FROM team_users WHERE id=$1", [id])
  ).rows[0];
  expect(record.password_hash).not.toContain("Synthetic-password");
  await expect(auth.login("alice", "wrong")).rejects.toMatchObject({
    code: "UNAUTHENTICATED",
  });
  const token = await auth.login("alice", "Synthetic-password-42");
  expect((await auth.authenticate(token)).id).toBe(id);
  const sessions = (
    await pool.query("SELECT token_hash FROM team_sessions WHERE user_id=$1", [
      id,
    ])
  ).rows;
  expect(sessions[0].token_hash).not.toBe(token);
  await auth.logout(token);
  await expect(auth.authenticate(token)).rejects.toMatchObject({
    code: "UNAUTHENTICATED",
  });
  const again = await auth.login("alice", "Synthetic-password-42");
  await pool.query("UPDATE team_users SET disabled=true WHERE id=$1", [id]);
  await expect(auth.authenticate(again)).rejects.toMatchObject({
    code: "UNAUTHENTICATED",
  });
});
test("materials and manual knowledge are project scoped and retraction remains historical", async () => {
  const { TeamMaterials } = await import(
    "../../packages/investigation/src/team/materials"
  );
  const { TeamKnowledge } = await import(
    "../../packages/investigation/src/team/knowledge"
  );
  const files = new TeamMaterials(pool),
    knowledge = new TeamKnowledge(pool);
  const id = await incidents.create(owner, project, input());
  const m = await files.upload(owner, id, {
    name: "trace.log",
    content: "timeout at checkout",
    kind: "log",
    source: "测试日志",
    timeEnd: "2026-11-13T02:00:00Z",
  });
  expect((await files.read(owner, id, m.id)).content).toContain("timeout");
  await expect(files.read(outsider, id, m.id)).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await incidents.transition(
    owner,
    id,
    (await incidents.get(owner, id)).revision,
    "in_progress",
    "开始",
  );
  const action = await incidents.addAction(owner, id, {
    kind: "mitigation",
    title: "回滚",
    ownerId: owner,
  });
  await incidents.completeAction(owner, id, action, "回滚成功", "测试记录");
  for (const state of ["verifying", "resolved"] as const)
    await incidents.transition(
      owner,
      id,
      (await incidents.get(owner, id)).revision,
      state,
      "人工观察验证",
    );
  const retro = await incidents.saveRetrospective(
    owner,
    id,
    (await incidents.get(owner, id)).revision,
    {
      summary: "恢复",
      causeStatus: "unknown",
      cause: "原因待查",
      lessons: "增加指标",
    },
  );
  const k = await knowledge.confirm(
    owner,
    id,
    retro,
    "已核实回滚后错误率恢复，根因未知",
  );
  expect(await knowledge.search(owner, project, "回滚")).toHaveLength(1);
  await expect(
    knowledge.search(outsider, project, "回滚"),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await knowledge.retract(owner, id, k, 1, "进一步核查");
  expect(await knowledge.search(owner, project, "回滚")).toHaveLength(0);
  expect(
    (
      await pool.query(
        "SELECT * FROM incident_knowledge_history WHERE knowledge_id=$1",
        [k],
      )
    ).rows,
  ).toHaveLength(2);
});

test("incident investigations are idempotent, scoped, budgeted and do not change incident status", async () => {
  const { TeamInvestigations } = await import(
    "../../packages/investigation/src/team/investigations"
  );
  const { TeamMaterials } = await import(
    "../../packages/investigation/src/team/materials"
  );
  const { TeamBudget } = await import(
    "../../packages/investigation/src/team/budget"
  );
  await new TeamBudget(pool).createPeriod(owner, "test-period", "1000000", 100);
  const id = await incidents.create(owner, project, input());
  const files = new TeamMaterials(pool);
  const m = await files.upload(owner, id, {
    name: "trace.log",
    content: "timeout",
    kind: "log",
    source: "合成记录",
    timeEnd: "2026-11-13T02:00:00Z",
  });
  const service = new TeamInvestigations(pool, {
    run: async () => ({
      facts: [],
      hypotheses: [],
      conflicts: [],
      missing: ["证据不足"],
      nextChecks: [],
    }),
    cancel: async () => {},
  });
  const request = {
    requestKey: randomUUID(),
    question: "分析超时",
    materialIds: [m.id],
    budgetUnits: "10000",
    strategy: "dynamic",
    contextMode: "native",
    period: "test-period",
  };
  const [a, b] = await Promise.all([
    service.create(owner, id, request),
    service.create(owner, id, request),
  ]);
  expect(a).toBe(b);
  expect((await incidents.get(owner, id)).investigations).toMatchObject([
    { id: a, question: request.question, requestKey: request.requestKey },
  ]);
  const sharedIncident = await incidents.get(viewer, id);
  expect(sharedIncident.investigations).toMatchObject([
    { id: a, question: request.question, requestKey: null },
  ]);
  expect(JSON.stringify(sharedIncident)).not.toContain(request.requestKey);
  await expect(
    service.create(owner, id, { ...request, question: "更改请求" }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(service.get(outsider, id, a)).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  const other = await incidents.create(owner, project, input());
  await expect(
    service.create(owner, other, { ...request, requestKey: randomUUID() }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  await service.start(owner, id, a);
  await service.close();
  expect((await incidents.get(owner, id)).status).toBe("open");
  const old = await new TeamBudget(pool).get(owner);
  expect(old[0].limit_units).toBe("1000000");
  await expect(
    new TeamBudget(pool).createPeriod(owner, "test-period", "2000000", 100),
  ).rejects.toMatchObject({ code: "CONFLICT" });
});

test("team HTTP requires session, rejects forged CSRF and never serves legacy unscoped APIs", async () => {
  const { startTeamWorkbench } = await import(
    "../../packages/investigation/src/team/server"
  );
  const { TeamAuth, csrfToken } = await import(
    "../../packages/investigation/src/team/auth"
  );
  const auth = new TeamAuth(pool);
  await auth.createUser(
    owner,
    "httpuser",
    "HTTP User",
    "Synthetic-password-42",
  );
  const app = await startTeamWorkbench(pool, { port: 0, root: process.cwd() });
  try {
    expect((await fetch(app.origin + "/api/team/projects")).status).toBe(401);
    expect((await fetch(app.origin + "/api/state")).status).toBe(404);
    const navigationHeaders = {
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
    };
    const navigationStatus = await new Promise<number | undefined>(
      (resolve, reject) => {
        httpGet(
          app.origin + "/",
          { headers: navigationHeaders },
          (response) => {
            response.resume();
            response.on("end", () => resolve(response.statusCode));
          },
        ).on("error", reject);
      },
    );
    expect(navigationStatus).toBe(200);
    expect(
      (await fetch(app.origin + "/api/team/me", { headers: navigationHeaders }))
        .status,
    ).toBe(403);

    const logged = await fetch(app.origin + "/api/team/login", {
      method: "POST",
      headers: { origin: app.origin, "content-type": "application/json" },
      body: JSON.stringify({
        username: "httpuser",
        password: "Synthetic-password-42",
      }),
    });
    expect(logged.status).toBe(200);
    const cookie = logged.headers.get("set-cookie")!.split(";")[0];
    const me = await (
      await fetch(app.origin + "/api/team/me", { headers: { cookie } })
    ).json();
    expect(me.user.username).toBe("httpuser");
    expect(
      (
        await fetch(app.origin + "/api/team/projects", {
          method: "POST",
          headers: {
            cookie,
            origin: app.origin,
            "content-type": "application/json",
          },
          body: '{"name":"bad"}',
        })
      ).status,
    ).toBe(403);
    const denied = await fetch(
      app.origin +
        "/api/team/incidents/" +
        (await incidents.create(owner, project, input())),
      { headers: { cookie } },
    );
    expect(denied.status).toBe(403);
    expect(
      (
        await fetch(app.origin + "/api/team/logout", {
          method: "POST",
          headers: { cookie, origin: app.origin, "x-csrf-token": me.csrf },
          body: "{}",
        })
      ).status,
    ).toBe(200);
    expect(
      (await fetch(app.origin + "/api/team/me", { headers: { cookie } }))
        .status,
    ).toBe(401);
  } finally {
    await app.close();
  }
});

test("reopened incident cannot reuse a previous recovery action as new verification", async () => {
  const id = await incidents.create(owner, project, input());
  await incidents.transition(owner, id, 1, "in_progress", "开始");
  const action = await incidents.addAction(owner, id, {
    kind: "mitigation",
    title: "回滚",
    ownerId: owner,
  });
  await incidents.completeAction(owner, id, action, "完成", "测试记录");
  for (const status of ["verifying", "resolved", "in_progress"] as const)
    await incidents.transition(
      owner,
      id,
      (await incidents.get(owner, id)).revision,
      status,
      "人工记录",
    );
  await expect(
    incidents.transition(
      owner,
      id,
      (await incidents.get(owner, id)).revision,
      "verifying",
      "复用旧记录",
    ),
  ).rejects.toMatchObject({ code: "INVALID_STATE" });
});
test("revoked project permission stops subsequent model dispatch authorization", async () => {
  const { teamDispatchAllowed } = await import(
    "../../packages/investigation/src/team/dispatch"
  );
  const id = await incidents.create(owner, project, input());
  const inv = randomUUID();
  await pool.query(
    "INSERT INTO budget_accounts(id,currency,unit_scale,limit_units) VALUES($1,'CNY',6,10000)",
    [inv],
  );
  await pool.query(
    "INSERT INTO investigations(id,scope,material_ids) VALUES($1,'{}','{}')",
    [inv],
  );
  await pool.query(
    "INSERT INTO incident_investigations(investigation_id,incident_id,created_by,request_key,request_hash) VALUES($1,$2,$3,$4,'test')",
    [inv, id, owner, randomUUID()],
  );
  expect(await teamDispatchAllowed(pool, inv)).toBe(true);
  await pool.query(
    "UPDATE team_members SET role='viewer' WHERE project_id=$1 AND user_id=$2",
    [project, owner],
  );
  expect(await teamDispatchAllowed(pool, inv)).toBe(false);
  await pool.query(
    "UPDATE team_members SET role='admin' WHERE project_id=$1 AND user_id=$2",
    [project, owner],
  );
});

test("investigation creation fits one database connection and redacts audit questions", async () => {
  const { TeamInvestigations } = await import(
    "../../packages/investigation/src/team/investigations"
  );
  const { TeamMaterials } = await import(
    "../../packages/investigation/src/team/materials"
  );
  const { TeamBudget } = await import(
    "../../packages/investigation/src/team/budget"
  );
  await new TeamBudget(pool).createPeriod(owner, "small-pool", "1000000", 100);
  const id = await incidents.create(owner, project, input());
  const m = await new TeamMaterials(pool).upload(owner, id, {
    name: "a.log",
    content: "timeout",
    kind: "log",
    source: "fixture",
    timeEnd: "2026-11-13T02:00:00Z",
  });
  const small = new Pool({
    connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
    options: `-c search_path=${schema},public`,
    max: 1,
    connectionTimeoutMillis: 200,
  });
  try {
    const inv = new TeamInvestigations(small, {
      run: async () => ({
        facts: [],
        hypotheses: [],
        conflicts: [],
        missing: ["missing"],
        nextChecks: [],
      }),
      cancel: async () => {},
    });
    await inv.create(owner, id, {
      requestKey: randomUUID(),
      question: "password=synthetic-sensitive-value",
      materialIds: [m.id],
      budgetUnits: "1000",
      strategy: "dynamic",
      contextMode: "native",
      period: "small-pool",
    });
    expect(
      JSON.stringify((await incidents.get(owner, id)).activities),
    ).not.toContain("synthetic-sensitive-value");
  } finally {
    await small.end();
  }
});

test("cancellation command and its audit roll back together on audit failure", async () => {
  const { TeamInvestigations } = await import(
    "../../packages/investigation/src/team/investigations"
  );
  const id = await incidents.create(owner, project, input());
  const inv = randomUUID();
  await pool.query(
    "INSERT INTO budget_accounts(id,currency,unit_scale,limit_units) VALUES($1,'CNY',6,10000)",
    [inv],
  );
  await pool.query(
    "INSERT INTO investigations(id,scope,material_ids) VALUES($1,$2,'{}')",
    [
      inv,
      JSON.stringify({
        project,
        environment: "test",
        version: "v42",
        timeStart: "2026-11-13T01:00:00Z",
        timeEnd: "2026-11-13T02:00:00Z",
        revision: 1,
      }),
    ],
  );
  await pool.query(
    "INSERT INTO incident_investigations VALUES($1,$2,$3,$4,'test',now())",
    [inv, id, owner, randomUUID()],
  );
  await pool.query(
    "CREATE FUNCTION reject_cancel_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.kind='investigation.cancel_requested' THEN RAISE EXCEPTION 'fixture audit failure'; END IF; RETURN NEW; END $$",
  );
  await pool.query(
    "CREATE TRIGGER reject_cancel BEFORE INSERT ON incident_activity FOR EACH ROW EXECUTE FUNCTION reject_cancel_audit()",
  );
  try {
    await expect(
      new TeamInvestigations(pool).cancel(owner, id, inv),
    ).rejects.toThrow("fixture audit failure");
    expect(
      (
        await pool.query(
          "SELECT 1 FROM investigation_outbox WHERE investigation_id=$1 AND kind='input.cancel'",
          [inv],
        )
      ).rowCount,
    ).toBe(0);
  } finally {
    await pool.query("DROP TRIGGER reject_cancel ON incident_activity");
    await pool.query("DROP FUNCTION reject_cancel_audit()");
  }
});

test("incident scope correction is versioned and leaves prior material snapshots unchanged", async () => {
  const { TeamMaterials } = await import(
    "../../packages/investigation/src/team/materials"
  );
  const files = new TeamMaterials(pool);
  const id = await incidents.create(owner, project, input());
  const m = await files.upload(owner, id, {
    name: "scope.log",
    content: "fixture",
    kind: "log",
    source: "fixture",
    timeEnd: "2026-11-13T02:00:00Z",
  });
  const row = await incidents.get(owner, id);
  await incidents.revise(owner, id, row.revision, {
    ...input(),
    environment: "staging",
    version: "v43",
    reason: "原环境填写错误",
  });
  expect((await incidents.get(owner, id)).environment).toBe("staging");
  expect((await files.read(owner, id, m.id)).scope.environment).toBe("test");
  await expect(
    incidents.revise(owner, id, row.revision, { ...input(), reason: "stale" }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
});

test("stored peak-price basis survives a manual-only service and reaches rendered report", async () => {
  const { TeamInvestigations } = await import(
    "../../packages/investigation/src/team/investigations"
  );
  const { renderReport } = await import(
    "../../packages/investigation/src/report/render"
  );
  const id = await incidents.create(owner, project, input()),
    inv = randomUUID(),
    attempt = randomUUID();
  await pool.query(
    "INSERT INTO budget_accounts(id,currency,unit_scale,limit_units) VALUES($1,'CNY',6,12000000)",
    [inv],
  );
  await pool.query(
    "INSERT INTO investigations(id,scope,material_ids,status,report) VALUES($1,$2,'{}','partial',$3)",
    [
      inv,
      JSON.stringify({
        project,
        environment: "test",
        version: "v42",
        timeStart: "2026-11-13T01:00:00Z",
        timeEnd: "2026-11-13T02:00:00Z",
        revision: 1,
      }),
      JSON.stringify({
        facts: [],
        hypotheses: [],
        missing: ["缺证据"],
        conflicts: [],
        nextChecks: [],
      }),
    ],
  );
  await pool.query(
    "INSERT INTO incident_investigations VALUES($1,$2,$3,$4,'fixture',now())",
    [inv, id, owner, randomUUID()],
  );
  await pool.query(
    "INSERT INTO budget_attempts(id,account_id,kind,maximum_units,actual_units,status,quote) VALUES($1,$2,'investigation',100000,69869,'settled',$3)",
    [attempt, inv, JSON.stringify({ billingBasis: "peak-price-upper-bound" })],
  );
  const view = await new TeamInvestigations(pool).get(owner, id, inv);
  expect(view.billingBasis).toBe("peak-price-upper-bound");
  expect(renderReport(view)).toContain("费用上界");
  expect(renderReport(view)).not.toContain("已结算：");
  await expect(
    new TeamInvestigations(pool).get(outsider, id, inv),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
});
test("retrospective freezes scope and linked investigation; old history never inherits revised scope", async () => {
  const { TeamKnowledge } = await import(
    "../../packages/investigation/src/team/knowledge"
  );
  const knowledge = new TeamKnowledge(pool),
    id = await incidents.create(owner, project, input());
  await pool.query("UPDATE incidents SET status='resolved' WHERE id=$1", [id]); // synthetic recovered state; scope/history test only
  const run = randomUUID();
  await pool.query(
    "INSERT INTO budget_accounts(id,currency,unit_scale,limit_units) VALUES($1,'CNY',6,1000)",
    [run],
  );
  await pool.query(
    "INSERT INTO investigations(id,scope,material_ids,status,report) VALUES($1,$2,'{}','partial',$3)",
    [
      run,
      { project, environment: "test", version: "v42" },
      {
        facts: [],
        hypotheses: [],
        missing: ["待核对"],
        conflicts: [],
        nextChecks: [],
      },
    ],
  );
  await pool.query(
    "INSERT INTO incident_investigations VALUES($1,$2,$3,$4,'fixture',now())",
    [run, id, owner, randomUUID()],
  );
  let row = await incidents.get(owner, id);
  const retro = await incidents.saveRetrospective(owner, id, row.revision, {
    summary: "复盘快照",
    causeStatus: "unknown",
    cause: "待验证",
    lessons: "保留来源",
    investigationId: run,
  } as any);
  row = await incidents.get(owner, id);
  expect(row.retrospectives[0].scope_snapshot.version).toBe("v42");
  expect(row.retrospectives[0].investigation_id).toBe(run);
  expect(row.retrospectives[0].investigation_snapshot.status).toBe("partial");
  await pool.query("UPDATE investigations SET status='running' WHERE id=$1", [
    run,
  ]);
  await expect(
    incidents.saveRetrospective(owner, id, row.revision, {
      summary: "运行中关联",
      causeStatus: "unknown",
      cause: "未知",
      lessons: "测试",
      investigationId: run,
    }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  expect(
    (await incidents.get(owner, id)).retrospectives[0].investigation_snapshot
      .status,
  ).toBe("partial");
  await pool.query("UPDATE investigations SET status='partial' WHERE id=$1", [
    run,
  ]);

  await knowledge.confirm(owner, id, retro, "scope history marker");
  await incidents.transition(
    owner,
    id,
    row.revision,
    "in_progress",
    "重新处理",
  );
  row = await incidents.get(owner, id);
  await incidents.revise(owner, id, row.revision, {
    ...input(),
    environment: "staging",
    version: "v43",
    reason: "更正",
  });
  expect(
    (await knowledge.search(owner, project, "scope history marker"))[0],
  ).toMatchObject({ environment: "test", version: "v42" });
  // An old retrospective has no snapshot: never backfill it from the current incident.
  const old = randomUUID();
  await pool.query(
    "INSERT INTO incident_retrospectives(id,incident_id,revision,summary,cause_status,cause,lessons,confirmed_by) VALUES($1,$2,999,'旧复盘','unknown','旧判断','旧经验',$3)",
    [old, id, owner],
  );
  await pool.query("UPDATE incidents SET status='resolved' WHERE id=$1", [id]);
  await knowledge.confirm(owner, id, old, "legacy history marker");
  expect(
    (await knowledge.search(owner, project, "legacy history marker"))[0],
  ).toMatchObject({ environment: null, version: null });
  const foreign = await incidents.create(owner, project, input());
  await pool.query("UPDATE incidents SET status='resolved' WHERE id=$1", [
    foreign,
  ]);
  row = await incidents.get(owner, foreign);
  await expect(
    incidents.saveRetrospective(owner, foreign, row.revision, {
      summary: "非法关联",
      causeStatus: "unknown",
      cause: "未知",
      lessons: "测试",
      investigationId: run,
    } as any),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
});
