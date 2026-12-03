import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, test } from "vitest";
import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { InvestigationService } from "../../packages/investigation/src/investigation/service";
import { MaterialStore } from "../../packages/investigation/src/materials/store";
import { MemoryDependencies } from "../../packages/investigation/src/memory/dependencies";
import { GlobalMemory } from "../../packages/investigation/src/personal/global-memory";
import { globalMemoryTool } from "../../packages/investigation/src/personal/global-memory-runtime";
import { PersonalMemory } from "../../packages/investigation/src/personal/memory";
import { ExperienceStore } from "../../packages/investigation/src/memory/experience";
import { TeamDirectory } from "../../packages/investigation/src/team/access";
import { IncidentService } from "../../packages/investigation/src/team/incidents";
import { TeamMaterials } from "../../packages/investigation/src/team/materials";

const schema = "personal_resources_" + randomUUID().replaceAll("-", "");
const connectionString =
  "postgres://postgres@127.0.0.1:55439/investigation_test";
const admin = new Pool({ connectionString });
const pool = new Pool({
  connectionString,
  options: `-c search_path=${schema}`,
});
const directory = new TeamDirectory(pool);
const incidents = new IncidentService(pool);
const materials = new MaterialStore(pool);
const memory = new ExperienceStore(pool);
const owner = randomUUID();
const viewer = randomUUID();
const outsider = randomUUID();
let project: string, otherProject: string;

beforeAll(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`);
  await applyAllMigrations(pool);
  for (const id of [owner, viewer, outsider])
    await pool.query(
      "INSERT INTO team_users(id,username,display_name,password_hash,is_admin) VALUES($1,$2,'fixture','non-login-fixture',$3)",
      [id, id, id === owner],
    );
  project = await directory.createProject(owner, "个人调查");
  otherProject = await directory.createProject(owner, "另一个项目");
  await directory.setMember(owner, project, viewer, "viewer");
});

afterAll(async () => {
  await pool.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

function incidentInput(environment: string) {
  return {
    title: "合成故障",
    impact: "合成测试",
    service: "orders",
    environment,
    version: "v1",
    severity: "P2",
    ownerId: owner,
    occurredAt: "2026-11-17T01:00:00Z",
  };
}
function newIncident(projectId = project, environment = "test") {
  return incidents.create(owner, projectId, incidentInput(environment));
}
async function reviseEnvironment(incident: string) {
  const row = await incidents.get(owner, incident);
  await incidents.revise(owner, incident, row.revision, {
    ...incidentInput("dev"),
    reason: "更正目标环境",
  });
}

async function finishedInvestigation(projectId = project) {
  const incident = await newIncident(projectId);
  const scope = {
    project: projectId,
    environment: "test",
    version: "v1",
    timeStart: "2026-11-17T01:00:00.000Z",
    timeEnd: "2026-11-17T02:00:00.000Z",
    revision: 1,
  };
  const item = await new TeamMaterials(pool).upload(owner, incident, {
    name: "synthetic.log",
    source: "synthetic",
    content: "connection wait reached the deadline",
    timeEnd: scope.timeEnd,
    kind: "log",
  });
  const service = new InvestigationService(pool, materials, async () => ({
    facts: [{ text: "连接等待时间达到期限", evidence: [item.ref] }],
    hypotheses: [],
    conflicts: [],
    nextChecks: [],
    missing: [],
  }));
  const investigation = await service.createInvestigation(scope, [item.id], {
    currency: "CNY",
    units: 10000n,
  });
  await pool.query(
    "INSERT INTO incident_investigations(investigation_id,incident_id,created_by,request_key,request_hash) VALUES($1,$2,$3,$4,'fixture')",
    [investigation, incident, owner, randomUUID()],
  );
  await service.run(investigation);
  return { investigation, scope, incident, service };
}

const basisInput = {
  name: "连接排查说明",
  kind: "procedure",
  content: "核对池等待时间\n收集超时原因",
  enabled: true,
} as const;

test("basis is scoped to project and environment, with write access required", async () => {
  const { PersonalResources } = await import(
    "../../packages/investigation/src/personal/resources"
  );
  const basis = new PersonalResources(pool);
  const ref = await basis.save(owner, project, "test", basisInput);
  expect(await basis.list(viewer, project, "test")).toContainEqual(ref);
  expect(await basis.list(owner, otherProject, "test")).toEqual([]);
  expect(await basis.list(owner, project, "dev")).toEqual([]);
  await expect(basis.list(outsider, project, "test")).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await expect(
    basis.save(viewer, project, "test", basisInput),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  const forbidden = [
    await newIncident(otherProject),
    await newIncident(project, "dev"),
  ];
  for (const incident of forbidden)
    await expect(basis.attach(owner, incident, [ref])).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  await expect(
    basis.attach(viewer, await newIncident(), [ref]),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
});

test("basis keeps immutable incident snapshots across concurrent retries, edits and disablement", async () => {
  const { PersonalResources } = await import(
    "../../packages/investigation/src/personal/resources"
  );
  const basis = new PersonalResources(pool);
  const incident = await newIncident();
  const first = await basis.save(owner, project, "test", basisInput);
  const [a, b] = await Promise.all([
    basis.attach(owner, incident, [first]),
    basis.attach(owner, incident, [first]),
  ]);
  expect(a).toHaveLength(1);
  expect(b).toEqual(a);
  const snapshot = await new TeamMaterials(pool).read(owner, incident, a[0]);
  expect(snapshot.kind).toBe("document");
  expect(snapshot.name).toContain("非运行观测");
  expect(snapshot.content).toContain("核对池等待时间");

  const second = await basis.save(owner, project, "test", {
    ...basisInput,
    ...first,
    content: "新版流程",
  });
  expect(second.revision).toBe(2);
  await expect(basis.save(owner, project, "test", first)).rejects.toMatchObject(
    { code: "CONFLICT" },
  );
  await expect(
    basis.attach(owner, await newIncident(), [first]),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  const updated = await basis.attach(owner, incident, [second]);
  expect(updated).not.toEqual(a);
  expect((await materials.get(updated[0])).content).toContain("新版流程");

  const disabled = await basis.save(owner, project, "test", {
    ...second,
    enabled: false,
  });
  expect(disabled.revision).toBe(3);
  await expect(
    basis.attach(owner, await newIncident(), [disabled]),
  ).rejects.toMatchObject({ code: "INVALID_STATE" });
  expect(await basis.attach(owner, incident, [first])).toEqual(a);
  expect(await materials.get(a[0])).toEqual(snapshot);
  await reviseEnvironment(incident);
  await expect(basis.attach(owner, incident, [first])).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  expect(await materials.get(a[0])).toEqual(snapshot);
});

test("only authorised users can see memory; a changed report cannot be confirmed from a stale view", async () => {
  const { PersonalMemory } = await import(
    "../../packages/investigation/src/personal/memory"
  );
  const personal = new PersonalMemory(pool);
  const { investigation, scope } = await finishedInvestigation();
  await expect(personal.prepare(viewer, investigation)).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  const { view, record } = await personal.prepare(owner, investigation);
  expect(record).toMatchObject({ status: "draft", usable: false });
  expect(await memory.recentExperience(scope)).toEqual([]);
  expect(await personal.list(owner, otherProject, "test")).toEqual([]);
  expect(await personal.list(owner, project, "dev")).toEqual([]);
  await expect(personal.list(outsider, project, "test")).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await pool.query(
    "UPDATE investigations SET report=jsonb_set(report,'{nextChecks}', '[\"更新后的排查步骤\"]'::jsonb) WHERE id=$1",
    [investigation],
  );
  await expect(
    personal.confirm(owner, investigation, view, "已核实的结果"),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await memory.recentExperience(scope)).toEqual([]);
});

test("confirmed memory is indexed as historical, and withdrawal invalidates reports that consumed it", async () => {
  const { PersonalMemory } = await import(
    "../../packages/investigation/src/personal/memory"
  );
  const cancelled: string[] = [];
  const personal = new PersonalMemory(pool, async (id) => {
    cancelled.push(id);
  });
  const { investigation, scope, incident } = await finishedInvestigation();
  const { view, record } = await personal.prepare(owner, investigation);
  await personal.confirm(
    owner,
    investigation,
    view,
    "核实结果：连接等待触发超时",
  );
  await expect(
    personal.confirm(owner, investigation, view, "尝试覆盖结果"),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await personal.list(viewer, project, "test")).toContainEqual(
    expect.objectContaining({
      id: record.id,
      usable: true,
      historical: true,
      outcome: "核实结果：连接等待触发超时",
    }),
  );
  const [hit] = await memory.searchExperience(scope, "连接等待");
  expect(hit).toMatchObject({ id: record.id, revision: 2, historical: true });
  const consuming = (await finishedInvestigation()).investigation;
  const session = "consumer-" + randomUUID();
  await pool.query(
    "INSERT INTO investigation_sessions(session_id,investigation_id) VALUES($1,$2)",
    [session, consuming],
  );
  await new MemoryDependencies(pool).record(session, [hit]);
  await expect(
    personal.retract(viewer, project, "test", record.id, 2, "撤回"),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    personal.retract(owner, project, "dev", record.id, 2, "撤回"),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  // Retraction refers to the selected memory, even after the source scope advances.
  await pool.query(
    "UPDATE investigations SET scope=jsonb_set(scope,'{revision}','2') WHERE id=$1",
    [investigation],
  );
  await reviseEnvironment(incident);
  expect(await personal.list(owner, project, "test")).toContainEqual(
    expect.objectContaining({ id: record.id, status: "confirmed" }),
  );
  expect(await personal.list(owner, project, "dev")).toEqual([]);
  await personal.retract(owner, project, "test", record.id, 2, "测试撤回");
  expect(await memory.searchExperience(scope, "连接等待")).toEqual([]);
  expect(cancelled).toEqual([consuming]);
  expect(
    (
      await pool.query("SELECT status,report FROM investigations WHERE id=$1", [
        consuming,
      ])
    ).rows[0],
  ).toEqual({ status: "waiting_user", report: null });
});

test("withdrawing memory invalidates past consumer revisions and their derived memory", async () => {
  const { PersonalMemory } = await import(
    "../../packages/investigation/src/personal/memory"
  );
  const cancelled: string[] = [];
  const personal = new PersonalMemory(pool, async (id) => {
    cancelled.push(id);
  });
  const dependencies = new MemoryDependencies(pool);
  const origin = await finishedInvestigation();
  const derived = await finishedInvestigation();
  const dependent = await finishedInvestigation();
  const confirm = async (investigation: string, outcome: string) => {
    const { view, record } = await personal.prepare(owner, investigation);
    await personal.confirm(owner, investigation, view, outcome);
    return { id: record.id, revision: record.revision + 1 };
  };
  const bind = async (
    investigation: string,
    hit: { id: string; revision: number },
  ) => {
    const session = randomUUID();
    await pool.query(
      "INSERT INTO investigation_sessions(session_id,investigation_id) VALUES($1,$2)",
      [session, investigation],
    );
    await dependencies.record(session, [hit]);
  };
  const first = await confirm(origin.investigation, "原始核实结果");
  await bind(derived.investigation, first);
  const second = await confirm(derived.investigation, "派生核实结果");
  await bind(dependent.investigation, second);

  // A later run which never consumes that memory remains valid.
  await pool.query(
    "UPDATE investigations SET scope=jsonb_set(scope,'{revision}','2'),status='queued',report=NULL WHERE id=$1",
    [derived.investigation],
  );
  expect((await derived.service.run(derived.investigation)).status).toBe(
    "completed",
  );

  await personal.retract(owner, project, "test", first.id, 2, "撤回原始经验");
  const history = async (id: string) =>
    (
      await pool.query(
        "SELECT scope_revision,source_withdrawn FROM investigation_report_history WHERE investigation_id=$1 ORDER BY scope_revision",
        [id],
      )
    ).rows;
  expect(await history(derived.investigation)).toEqual([
    { scope_revision: 1, source_withdrawn: true },
    { scope_revision: 2, source_withdrawn: false },
  ]);
  expect(await history(dependent.investigation)).toEqual([
    { scope_revision: 1, source_withdrawn: true },
  ]);
  expect(await personal.list(owner, project, "test")).toContainEqual(
    expect.objectContaining({ id: second.id, status: "retracted" }),
  );
  expect(cancelled).toEqual([dependent.investigation]);
  expect((await derived.service.get(derived.investigation)).status).toBe(
    "completed",
  );
});

test("a continued run inherits the prior report's memory deps and refuses a withdrawn report", async () => {
  const { PersonalMemory } = await import(
    "../../packages/investigation/src/personal/memory"
  );
  const personal = new PersonalMemory(pool);
  const dependencies = new MemoryDependencies(pool);
  const source = await finishedInvestigation();
  const consumer = await finishedInvestigation();
  const { view, record } = await personal.prepare(owner, source.investigation);
  await personal.confirm(owner, source.investigation, view, "续查引用经验");

  const previous = {
    scopeRevision: 1,
    runId: (
      await pool.query("SELECT run_id FROM investigations WHERE id=$1", [
        consumer.investigation,
      ])
    ).rows[0].run_id as string,
  };
  const bindSession = async (revision: number, runId: string) => {
    const session = randomUUID();
    await pool.query(
      "INSERT INTO investigation_sessions(session_id,investigation_id,scope_revision,run_id) VALUES($1,$2,$3,$4)",
      [session, consumer.investigation, revision, runId],
    );
    return session;
  };
  const firstSession = await bindSession(1, previous.runId);
  await dependencies.record(firstSession, [{ id: record.id, revision: 2 }]);
  const resume = async (revision: number) => {
    const runId = randomUUID();
    await pool.query(
      "UPDATE investigations SET scope=jsonb_set(scope,'{revision}',to_jsonb($2::integer)),run_id=$3,status='running',report=NULL WHERE id=$1",
      [consumer.investigation, revision, runId],
    );
    return bindSession(revision, runId);
  };

  const continued = await resume(2);
  await dependencies.inherit(continued, previous);
  expect(
    (
      await pool.query(
        "SELECT experience_id,revision FROM memory_consumptions WHERE session_id=$1",
        [continued],
      )
    ).rows,
  ).toEqual([{ experience_id: record.id, revision: 2 }]);

  await personal.retract(owner, project, "test", record.id, 2, "撤回续查经验");
  expect((await consumer.service.get(consumer.investigation)).status).toBe(
    "waiting_user",
  );
  const resumed = await resume(3);
  await expect(dependencies.inherit(resumed, previous)).rejects.toThrow(
    /previous report/i,
  );
});

test("confirmation remains successful when indexing fails and a later scoped list retries it", async () => {
  const { PersonalMemory } = await import(
    "../../packages/investigation/src/personal/memory"
  );
  const personal = new PersonalMemory(pool);
  const { investigation, scope } = await finishedInvestigation();
  const { view, record } = await personal.prepare(owner, investigation);
  const outcome = "索引刷新后可检索的核实结果";
  await pool.query(`
    CREATE FUNCTION reject_memory_index() RETURNS trigger LANGUAGE plpgsql AS
    'BEGIN RAISE EXCEPTION ''index temporarily unavailable''; END';
    CREATE TRIGGER reject_index_refresh BEFORE INSERT OR UPDATE ON memory_index
    FOR EACH ROW EXECUTE FUNCTION reject_memory_index()
  `);
  try {
    await expect(
      personal.confirm(owner, investigation, view, outcome),
    ).resolves.toBeUndefined();
    expect(await memory.searchExperience(scope, outcome)).toEqual([]);
  } finally {
    await pool.query("DROP TRIGGER reject_index_refresh ON memory_index");
  }
  await pool.query(
    "UPDATE memory_pending SET next_attempt_at=now() WHERE experience_id=$1",
    [record.id],
  );
  expect(await personal.list(viewer, project, "test")).toContainEqual(
    expect.objectContaining({ id: record.id, status: "confirmed" }),
  );
  expect(await memory.searchExperience(scope, outcome)).toContainEqual(
    expect.objectContaining({ id: record.id }),
  );
});

async function globalConsumer(actor: string) {
  const dest = await finishedInvestigation(otherProject);
  await pool.query("UPDATE investigations SET status='running' WHERE id=$1", [
    dest.investigation,
  ]);
  await pool.query(
    "INSERT INTO workbench_settings(investigation_id,strategy,scenario,memory_enabled) VALUES($1,'dynamic-single','normal',true)",
    [dest.investigation],
  );
  await pool.query("INSERT INTO personal_memory_runs VALUES($1,1,$2)", [
    dest.investigation,
    actor,
  ]);
  const session = randomUUID();
  await pool.query(
    `INSERT INTO investigation_sessions(session_id,investigation_id,scope_revision,run_id)
    SELECT $1,id,1,run_id FROM investigations WHERE id=$2`,
    [session, dest.investigation],
  );
  const tool = await globalMemoryTool(pool, session, dest.scope);
  return { ...dest, session, tool };
}
const method = {
  title: "核对采样窗口",
  content: "分别核对观测窗口与版本。",
  enabled: true,
};
const exec = { signal: new AbortController().signal } as Parameters<
  NonNullable<Awaited<ReturnType<typeof globalMemoryTool>>>["execute"]
>[1];

test("global methods are private, versioned and bound only when read by the current authorized actor", async () => {
  const cancelled: string[] = [];
  const library = new GlobalMemory(pool, async (id) => {
    cancelled.push(id);
  });
  const created = await library.save(owner, method);
  expect(created).toMatchObject({
    ...method,
    origin: "manual",
    state: "active",
    revision: 1,
  });
  expect(await library.list(outsider)).toEqual([]);
  await expect(
    library.save(outsider, { ...created, title: "不应更新" }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  const changed = await library.save(owner, {
    ...created,
    content: "独立核对采样时间。",
  });
  await expect(
    library.save(owner, { ...created, enabled: false }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await directory.setMember(owner, otherProject, outsider, "member");
  const foreign = await globalConsumer(outsider);
  expect(foreign.tool).toBeUndefined();
  // Even an authenticated database session carries no personal authority after the incident binding disappears.
  await pool.query(
    "DELETE FROM incident_investigations WHERE investigation_id=$1",
    [foreign.investigation],
  );
  await expect(
    globalMemoryTool(pool, foreign.session, foreign.scope),
  ).rejects.toThrow(/authorization changed/);
  const current = await globalConsumer(owner);
  expect(current.tool?.name).toBe("memory_global");
  const dependencies = new MemoryDependencies(pool);
  expect(
    (
      await pool.query(
        "SELECT 1 FROM global_memory_consumptions WHERE session_id=$1",
        [current.session],
      )
    ).rowCount,
  ).toBe(0);
  expect(await current.tool!.execute({ query: "核对采样" }, exec)).toEqual([
    {
      id: created.id,
      revision: 2,
      title: method.title,
      content: changed.content,
      scope: "global",
      historical: true,
    },
  ]);
  expect(await dependencies.invalid(current.investigation)).toBe(false);
  await pool.query(
    "UPDATE workbench_settings SET memory_enabled=false WHERE investigation_id=$1",
    [current.investigation],
  );
  await expect(current.tool!.execute({}, exec)).rejects.toThrow(
    /authorization changed/,
  );
  const disabled = await library.save(owner, { ...changed, enabled: false });
  expect(disabled.state).toBe("disabled");
  expect(cancelled).toEqual([current.investigation]);
  expect((await current.service.get(current.investigation)).status).toBe(
    "waiting_user",
  );
  expect((await foreign.service.get(foreign.investigation)).status).toBe(
    "running",
  );
});

test("promotion exports only the reviewed method and rechecks source access, evidence and revision on each read", async () => {
  const library = new GlobalMemory(pool, async () => {});
  const personal = new PersonalMemory(pool);
  const origin = await finishedInvestigation();
  const { view, record } = await personal.prepare(owner, origin.investigation);
  const source = {
    projectId: project,
    environment: "test",
    experienceId: record.id,
    revision: 1,
  };
  await expect(
    library.save(owner, { ...method, source }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await personal.confirm(
    owner,
    origin.investigation,
    view,
    "项目私有的原始结果",
  );
  await expect(
    library.save(owner, { ...method, source }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  source.revision = 2;
  await expect(
    library.save(viewer, { ...method, source }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    library.save(owner, {
      ...method,
      source: { ...source, projectId: otherProject },
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  const submission = { ...method, source, requestKey: randomUUID() };
  const saved = await library.save(owner, submission);
  expect(await library.save(owner, submission)).toEqual(saved);
  await expect(
    library.save(owner, { ...method, requestKey: submission.requestKey }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(saved).toMatchObject({ origin: "project", state: "active" });
  expect(
    await memory.recentExperience({ ...origin.scope, project: otherProject }),
  ).toEqual([]);
  const dest = await globalConsumer(owner);
  const hits = await dest.tool!.execute({ query: "核对采样" }, exec);
  expect(hits).toEqual([
    {
      id: saved.id,
      revision: 1,
      title: method.title,
      content: method.content,
      scope: "global",
      historical: true,
    },
  ]);
  await pool.query(
    "UPDATE team_members SET role='viewer' WHERE project_id=$1 AND user_id=$2",
    [project, owner],
  );
  try {
    expect(await dest.tool!.execute({}, exec)).toEqual([]);
    expect(
      (await library.list(owner)).find((m) => m.id === saved.id)?.state,
    ).toBe("needs_review");
  } finally {
    await pool.query(
      "UPDATE team_members SET role='admin' WHERE project_id=$1 AND user_id=$2",
      [project, owner],
    );
  }
  await personal.retract(
    owner,
    project,
    "test",
    record.id,
    source.revision,
    "合成撤回",
  );
  expect(
    (await library.list(owner)).find((m) => m.id === saved.id)?.state,
  ).toBe("needs_review");
  await expect(library.save(owner, submission)).rejects.toMatchObject({
    code: "CONFLICT",
  });
  expect((await dest.service.get(dest.investigation)).status).toBe(
    "waiting_user",
  );
  expect((await globalConsumer(owner)).tool).toBeUndefined();
});

test("promoted methods follow upstream retractions before a cleanup job and reject inheritance by a different user", async () => {
  const library = new GlobalMemory(pool, async () => {});
  const personal = new PersonalMemory(pool);
  const deps = new MemoryDependencies(pool);
  const upstream = await finishedInvestigation(),
    derived = await finishedInvestigation();
  async function confirm(inv: string) {
    const { view, record } = await personal.prepare(owner, inv);
    await personal.confirm(owner, inv, view, "合成确认结果");
    return { id: record.id, revision: record.revision + 1 };
  }
  const pinned = await confirm(upstream.investigation);
  const firstSession = randomUUID();
  await pool.query(
    "INSERT INTO investigation_sessions(session_id,investigation_id) VALUES($1,$2)",
    [firstSession, derived.investigation],
  );
  await deps.record(firstSession, [pinned]);
  const promoted = await confirm(derived.investigation);
  const entry = await library.save(owner, {
    ...method,
    source: {
      projectId: project,
      environment: "test",
      experienceId: promoted.id,
      revision: promoted.revision,
    },
  });
  const consumer = await globalConsumer(owner);
  await consumer.tool!.execute({}, exec);
  const previous = {
    scopeRevision: 1,
    runId: (
      await pool.query("SELECT run_id FROM investigations WHERE id=$1", [
        consumer.investigation,
      ])
    ).rows[0].run_id,
  };
  const nextSession = randomUUID(),
    nextRun = randomUUID();
  await pool.query(
    "UPDATE investigations SET run_id=$2,scope=jsonb_set(scope,'{revision}','2') WHERE id=$1",
    [consumer.investigation, nextRun],
  );
  await pool.query(
    "INSERT INTO investigation_sessions(session_id,investigation_id,scope_revision,run_id) VALUES($1,$2,2,$3)",
    [nextSession, consumer.investigation, nextRun],
  );
  await pool.query("INSERT INTO personal_memory_runs VALUES($1,2,$2)", [
    consumer.investigation,
    outsider,
  ]);
  await expect(deps.inherit(nextSession, previous)).rejects.toThrow(
    /previous report/i,
  );
  await pool.query(
    "UPDATE personal_memory_runs SET actor_id=$2 WHERE investigation_id=$1 AND scope_revision=2",
    [consumer.investigation, owner],
  );
  await deps.inherit(nextSession, previous);
  expect(
    (
      await pool.query(
        "SELECT memory_id FROM global_memory_consumptions WHERE session_id=$1",
        [nextSession],
      )
    ).rows,
  ).toEqual([{ memory_id: entry.id }]);
  await memory.retractExperience(pinned.id, pinned.revision, "合成上游撤回");
  expect(
    (
      await pool.query("SELECT status FROM memory_experiences WHERE id=$1", [
        promoted.id,
      ])
    ).rows[0].status,
  ).toBe("confirmed");
  expect(
    (await library.list(owner)).find((m) => m.id === entry.id)?.state,
  ).toBe("needs_review");
  expect(await deps.invalid(consumer.investigation)).toBe(true);
  expect((await globalConsumer(owner)).tool).toBeUndefined();
});

test("global method creation retries share one version and reject changed inputs, edits and other users", async () => {
  const library = new GlobalMemory(pool, async () => {});
  const requestKey = randomUUID();
  const input = { ...method, requestKey };
  const [first, second] = await Promise.all([
    library.save(owner, input),
    library.save(owner, input),
  ]);
  expect(first).toMatchObject({ id: requestKey, revision: 1 });
  expect(second).toEqual(first);
  await expect(library.save(outsider, input)).rejects.toMatchObject({
    code: "CONFLICT",
  });
  for (const alternate of [
    { title: "不同名称" },
    { content: "不同内容" },
    { enabled: false },
  ])
    await expect(
      library.save(owner, { ...input, ...alternate }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(
    library.save(owner, { ...first, requestKey }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  await library.save(owner, { ...first });
  await expect(library.save(owner, input)).rejects.toMatchObject({
    code: "CONFLICT",
  });
  await expect(
    library.save(owner, { ...input, requestKey: "incorrect" }),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
});
