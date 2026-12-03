import { afterAll, beforeAll, expect, test } from "vitest";
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DeepSeekHarness } from "@deepseek-ai/dsh-sdk-client";
import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { sourceMcpFixture } from "../support/source-mcp-fixture.mjs";
import { sourceEnvironment } from "../../packages/investigation/src/sources/config";
import { SourceService } from "../../packages/investigation/src/sources/service";
import { TeamDirectory } from "../../packages/investigation/src/team/access";
import { IncidentService } from "../../packages/investigation/src/team/incidents";
import { TeamInvestigations } from "../../packages/investigation/src/team/investigations";
import { TeamBudget } from "../../packages/investigation/src/team/budget";
import { GlobalMemory } from "../../packages/investigation/src/personal/global-memory";
import { PersonalResources } from "../../packages/investigation/src/personal/resources";
import { ExperienceStore } from "../../packages/investigation/src/memory/experience";
import { TaskBoard } from "../../packages/investigation/src/tasks/board";
import { StartupRecovery } from "../../packages/investigation/src/tasks/startup-recovery";
import { TeamMaterials } from "../../packages/investigation/src/team/materials";
import { MaterialStore } from "../../packages/investigation/src/materials/store";

const connectionString =
  "postgres://postgres@127.0.0.1:55439/investigation_test";
const schema = "delegation_" + randomUUID().replaceAll("-", "");
const admin = new Pool({ connectionString });
const pool = new Pool({
  connectionString,
  options: "-c search_path=" + schema + ",public",
});

beforeAll(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`);
  await applyAllMigrations(pool);
});
afterAll(async () => {
  await pool.end();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
});

async function run(mode: string) {
  const demoMode = mode === "demo" || mode === "demo-basis-fallback";
  const dir = await mkdtemp(join(tmpdir(), "delegation-"));
  const fixture = [
    "success",
    "publish-source-revoked",
    "finish-source-disabled",
    "finish-source-revised",
    "recover-source-revoked",
  ].includes(mode)
    ? await sourceMcpFixture()
    : undefined;
  let harness: DeepSeekHarness | undefined;
  try {
    const actor = randomUUID();
    await pool.query(
      "INSERT INTO team_users(id,username,display_name,password_hash,is_admin) VALUES($1,$2,'owner','fixture',true)",
      [actor, "owner-" + mode],
    );
    const project = await new TeamDirectory(pool).createProject(
      actor,
      "委派" + mode,
    );
    const incident = await new IncidentService(pool).create(actor, project, {
      title: "委派测试",
      impact: "合成",
      service: "orders",
      environment: "test",
      version: "v1",
      severity: "P2",
      ownerId: actor,
      occurredAt: "2026-11-17T00:00:00Z",
    });
    const materials = new TeamMaterials(pool);
    const upload = (
      name: string,
      content: string,
      kind: "code" | "log" | "document",
    ) =>
      materials.upload(actor, incident, {
        name,
        content,
        kind,
        source: "离线测试材料",
        timeEnd: "2026-11-17T01:00:00Z",
      });
    const code = await upload("wait.go", "配置声明调用等待上限", "code");
    const ignored = await upload("unselected.log", "未选中的材料", "log");
    const source = fixture
      ? await new SourceService(pool).save(actor, project, {
          name: "本机测试 MCP",
          enabled: true,
          environment: "test",
          config: {
            kind: "mcp",
            url: fixture.url,
            allowedTools: ["read_events"],
          },
        })
      : undefined;
    const log = [
      "success",
      "insufficient",
      "basis-only",
      "demo-basis-fallback",
    ].includes(mode)
      ? undefined
      : await upload("runtime.log", "运行材料中记录请求失败", "log");
    let basisId: string | undefined;
    if (mode === "basis-only" || demoMode) {
      const resources = new PersonalResources(pool);
      const basis = await resources.save(actor, project, "test", {
        name: "操作手册",
        content: "声明流程要求",
        kind: "procedure",
        enabled: true,
      });
      [basisId] = await resources.attach(actor, incident, [basis]);
    }
    const period = "delegation-" + mode;
    await new TeamBudget(pool).createPeriod(
      actor,
      period,
      "1000000",
      mode === "limit" ? 2 : 12,
    );
    const service = new TeamInvestigations(pool, {
      run: async () => {
        throw Error("unused");
      },
      cancel: async () => {},
    });
    const request = {
      requestKey: randomUUID(),
      question: "核对调用等待和请求失败的依据",
      materialIds: [
        code.id,
        ...(log ? [log.id] : []),
        ...(basisId ? [basisId] : []),
      ],
      sourceIds: source ? [source.id] : [],
      budgetUnits: "100000",
      strategy: "dynamic-single",
      contextMode: "native",
      cooperationEnabled: mode !== "disabled",
      memoryEnabled: mode === "demo",
      period,
    } as const;
    const id = await service.create(actor, incident, request);
    const historical = "历史确认的运行结论专用标记";
    let experienceId;
    if (mode === "demo") {
      await new GlobalMemory(pool, async () => {}).save(actor, {
        title: "合成跨项目方法",
        content: "核对两个独立观测窗口",
        enabled: true,
      });
      const earlier = await service.create(actor, incident, {
        ...request,
        requestKey: randomUUID(),
        materialIds: [ignored.id],
      });
      await pool.query(
        "UPDATE investigations SET status='completed',report=$2::jsonb WHERE id=$1",
        [
          earlier,
          JSON.stringify({
            facts: [{ text: "历史材料", evidence: [ignored.ref] }],
            hypotheses: [],
            conflicts: [],
            missing: [],
            nextChecks: [],
          }),
        ],
      );
      const memory = new ExperienceStore(pool);
      experienceId = await memory.draftExperience(earlier);
      await memory.confirmExperience(experienceId, 1, {
        actor,
        verifiedOutcome: historical,
      });
    }
    const inputPath = join(dir, "input.json"),
      resultPath = join(dir, "result.json"),
      tracePath = join(dir, "trace.jsonl"),
      patch = join(dir, "patch.yml");
    await writeFile(
      inputPath,
      JSON.stringify({ id, mode, sourceId: source?.id }),
    );
    await writeFile(
      patch,
      "- insert:\n    - id: delegation-fixture\n      name: " +
        JSON.stringify(resolve("tests/support/delegation-plugin.mjs")) +
        "\n" +
        (demoMode
          ? "- insert:\n    - id: local-demo-provider\n      name: " +
            JSON.stringify(
              resolve("packages/investigation/demo/provider.mjs"),
            ) +
            "\n"
          : ""),
    );
    harness = new DeepSeekHarness({
      profile: "sdk-minimal",
      dshHome: join(dir, "home"),
      processCwd: dir,
      patches: [resolve("profiles/investigation.patch.yml"), patch],
      env: {
        ...sourceEnvironment({}),
        PATH: process.env.PATH,
        HOME: dir,
        DELEGATION_SCHEMA: schema,
        DELEGATION_INPUT: inputPath,
        DELEGATION_RESULT: resultPath,
        DELEGATION_TRACE: tracePath,
      },
      initializeTimeoutMs: 15000,
      requestTimeoutMs: 15000,
    });
    await harness.start();
    let result;
    for (let i = 0; i < 400; i++) {
      try {
        result = JSON.parse(await readFile(resultPath, "utf8"));
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(result).toBeDefined();
    expect(result.error).toBeUndefined();
    const tasks = (
      await pool.query(
        `SELECT t.id,t.role,t.status,s.session_id,s.material_ids,a.payload AS artifact
       FROM tasks t LEFT JOIN investigation_sessions s ON s.task_id=t.id
       LEFT JOIN task_artifacts a ON a.task_id=t.id AND a.valid
       WHERE t.investigation_id=$1 ORDER BY t.role`,
        [id],
      )
    ).rows;
    const ledger = (
      await pool.query(
        "SELECT status,actual_units,quote->>'sessionId' AS session_id,dispatched_at FROM budget_attempts WHERE account_id=$1 ORDER BY created_at",
        [id],
      )
    ).rows;
    const trace = demoMode
      ? []
      : (await readFile(tracePath, "utf8")).trim().split("\n").map(JSON.parse);
    return {
      id,
      actor,
      incident,
      code,
      log,
      basisId,
      ignored,
      sourceCalls: fixture?.calls,
      historical,
      experienceId,
      result,
      tasks,
      ledger,
      trace,
    };
  } finally {
    await harness?.close();
    await fixture?.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test("primary delegates newly collected evidence via dsh, consumes two durable worker reports, and reuses duplicate output", async () => {
  const { id, code, ignored, result, tasks, ledger, trace, sourceCalls } =
    await run("success");
  expect(result.status).toBe("completed");
  expect(
    result.report.facts.map((fact: { text: string }) => fact.text),
  ).toEqual([
    "主调查综合：代码材料声明调用等待上限",
    "主调查综合：运行材料中记录请求失败",
  ]);
  expect(tasks).toHaveLength(2);
  expect(tasks[0]).toMatchObject({
    role: "code",
    status: "succeeded",
    material_ids: [code.id],
  });
  expect(tasks[1]).toMatchObject({ role: "log", status: "succeeded" });
  expect(tasks[1].material_ids).toHaveLength(1);
  const captured = result.report.facts[1].evidence[0];
  expect(tasks[1].material_ids).toEqual([captured.materialId]);
  expect(await new MaterialStore(pool).get(captured.materialId)).toMatchObject({
    content: expect.stringContaining("request=r1 status=504"),
  });
  expect(sourceCalls).toHaveLength(1);
  for (const task of tasks) {
    expect(task.artifact.report.facts).toHaveLength(1);
    expect(task.session_id).toMatch(/^task-/);
  }
  const rootSession = "investigation-" + id + "-r1";
  expect(trace.at(-1).repeat).toEqual(trace.at(-1).delegation);
  expect(trace.at(-1).delegation.report.facts).toHaveLength(2);
  expect(trace[0].tools).toContain("investigation_delegate");
  for (const call of trace.filter((item) => item.input?.role)) {
    expect(call.tools).not.toContain("investigation_delegate");
    expect(call.tools).not.toContain("source_collect");
    expect(call.tools).not.toContain("memory_read");
    expect(JSON.stringify(call.input)).not.toContain(ignored.id);
  }
  expect(new Set(ledger.map((a) => a.session_id))).toEqual(
    new Set([rootSession, ...tasks.map((t) => t.session_id)]),
  );
  expect(ledger.filter((a) => a.session_id !== rootSession)).toHaveLength(2);
  expect(ledger).toHaveLength(6);
  expect(ledger.every((a) => a.status === "settled" && a.dispatched_at)).toBe(
    true,
  );
  expect(result.cost).toMatchObject({
    settled: "96",
    reserved: "0",
    unknown: "0",
  });
});

test.each([
  "disabled",
  "insufficient",
  "basis-only",
  "limit",
  "stale",
  "revoked",
])("delegate starts no workers when %s", async (mode) => {
  const { tasks, ledger, trace } = await run(mode);
  expect(tasks).toEqual([]);
  expect(ledger.every((a) => a.session_id.startsWith("investigation-"))).toBe(
    true,
  );
  if (mode === "disabled")
    expect(trace[0].tools).not.toContain("investigation_delegate");
  if (["insufficient", "basis-only", "limit"].includes(mode))
    expect(trace.at(-1).delegation).toMatchObject({
      status: "unavailable",
      report: { facts: [], missing: [expect.any(String)] },
    });
});

test("invalid worker refs cannot enter a durable artifact or the primary report", async () => {
  const { result, tasks, trace } = await run("invalid");
  expect(result.status).toBe("partial");
  expect(tasks[0]).toMatchObject({ role: "code", status: "succeeded" });
  expect(tasks[1]).toMatchObject({
    role: "log",
    status: "failed",
    artifact: null,
  });
  expect(trace.at(-1).delegation.report.failures).toMatchObject([
    { role: "log" },
  ]);
  expect(result.report.facts).toHaveLength(1);
  expect(result.report.failures).toMatchObject([{ role: "log" }]);
  expect(result.report.missing).not.toHaveLength(0);
});

test("cancelling the primary aborts both worker streams and persists no late artifact", async () => {
  const { result, tasks, ledger, trace } = await run("cancelled");
  expect(result.status).toBe("cancelled");
  expect(tasks.map((t) => t.status)).toEqual(["cancelled", "cancelled"]);
  expect(tasks.every((t) => !t.artifact)).toBe(true);
  expect(
    new Set(
      trace.filter((event) => event.aborted).map((event) => event.aborted),
    ),
  ).toEqual(new Set(tasks.map((t) => t.session_id)));
  expect(ledger.filter((a) => a.status === "unknown")).toHaveLength(2);
});

test("a worker with unknown charges blocks the primary continuation", async () => {
  const { result, ledger } = await run("unknown");
  expect(result.status).toBe("paused_budget");
  expect(
    ledger.filter(
      (a) => a.session_id.startsWith("investigation-") && a.dispatched_at,
    ),
  ).toHaveLength(1);
  expect(ledger.filter((a) => a.status === "unknown")).toHaveLength(1);
});

test("the demo provider reads confirmed history and synthesizes worker results as current material observations", async () => {
  const {
    id,
    result,
    tasks,
    historical,
    experienceId,
    ignored,
    code,
    log,
    basisId,
  } = await run("demo");
  expect(result.status).toBe("partial");
  expect(tasks).toMatchObject([
    { role: "code", status: "succeeded", material_ids: [code.id] },
    { role: "log", status: "succeeded", material_ids: [log?.id] },
  ]);
  const primary = (
    await pool.query(
      "SELECT material_ids FROM investigation_sessions WHERE investigation_id=$1 AND task_id IS NULL",
      [id],
    )
  ).rows[0];
  expect(primary.material_ids).toContain(basisId);
  expect(result.report.facts).toHaveLength(2);
  expect(
    result.report.facts.map(
      (fact: { evidence: { materialId: string }[] }) =>
        fact.evidence[0].materialId,
    ),
  ).toEqual(tasks.map((task) => task.material_ids[0]));
  expect(JSON.stringify(result.report)).not.toContain(historical);
  expect(JSON.stringify(result.report)).not.toContain(ignored.id);
  expect(JSON.stringify(result.report)).not.toContain(basisId);
  expect(result.provenance.globalMethods).toEqual({ returned: 1, usable: 1 });
  expect(JSON.stringify(result.report)).not.toContain("合成跨项目方法");
  expect(result.provenance.memories).toEqual([
    { id: experienceId, revision: 2, usable: true },
  ]);
  expect(
    result.provenance.sessions.find((s: { id: string }) =>
      s.id.startsWith("investigation-"),
    ).tools,
  ).toMatchObject([
    { tool: "memory_recent", state: "returned" },
    { tool: "memory_read", state: "returned" },
    { tool: "memory_global", state: "returned" },
    { tool: "investigation_delegate", state: "returned" },
  ]);
});

test("primary may resolve a role-local evidence gap using the other worker's evidence", async () => {
  const { result, tasks, trace } = await run("local-gap");
  expect(tasks.map((task) => task.status)).toEqual(["succeeded", "succeeded"]);
  expect(trace.at(-1).delegation.report.localNotes[0].missing).toEqual([
    "代码材料未提供请求失败日志",
  ]);
  expect(result.status).toBe("completed");
  expect(result.report.missing).toEqual([]);
  expect(result.report.localNotes[0].missing).toEqual([
    "代码材料未提供请求失败日志",
  ]);
});

test("the demo reads actual code when the last selected snapshot is a preset basis and no log is available", async () => {
  const { result, tasks, code, basisId } = await run("demo-basis-fallback");
  expect(tasks).toEqual([]);
  expect(result.status).toBe("partial");
  expect(result.report.facts).toMatchObject([
    { evidence: [{ materialId: code.id }] },
  ]);
  expect(JSON.stringify(result.report)).not.toContain(basisId);
});

test("startup retains work artifacts while an interrupted primary still awaits its own report", async () => {
  const { id, tasks, ledger } = await run("recovery");
  expect(tasks.map((task) => task.status)).toEqual(["succeeded", "succeeded"]);
  await pool.query(
    "UPDATE investigations SET status='running',report=NULL WHERE id=$1",
    [id],
  );
  await new StartupRecovery(pool, async () => ({
    state: "incomplete",
  })).recover();

  const recovered = (
    await pool.query("SELECT status,report FROM investigations WHERE id=$1", [
      id,
    ])
  ).rows[0];
  expect(recovered.status).toBe("waiting_user");
  expect(recovered.report).toMatchObject({
    facts: [],
    localNotes: [{ role: "code" }, { role: "log" }],
    missing: [expect.stringContaining("主调查")],
  });
  const artifacts = (
    await pool.query(
      "SELECT task_id FROM task_artifacts WHERE valid AND task_id=ANY($1::uuid[])",
      [tasks.map((task) => task.id)],
    )
  ).rows;
  expect(artifacts).toHaveLength(2);
  const fees = (
    await pool.query(
      "SELECT count(*)::int AS n FROM budget_attempts WHERE account_id=$1",
      [id],
    )
  ).rows[0].n;
  expect(fees).toBe(ledger.length);
});

test.each(["publish-actor-revoked", "publish-source-revoked"])(
  "task publication checks permission again inside the transaction when %s",
  async (mode) => {
    const { id, code, result } = await run(mode);
    const board = new TaskBoard(pool);
    const taskId = await board.enqueueTask({
      investigationId: id,
      role: "code",
      scopeRevision: 1,
      dependsOn: [],
    });
    const lease = await board.claimTask(taskId, "fixture");
    if (mode === "publish-actor-revoked") {
      await pool.query(
        "UPDATE team_members SET role='viewer' WHERE project_id=$1",
        [result.scope.project],
      );
    } else {
      const disabled = await pool.query(
        "UPDATE data_sources s SET enabled=false FROM investigation_sources b WHERE b.source_id=s.id AND b.investigation_id=$1",
        [id],
      );
      expect(disabled.rowCount).toBe(1);
    }
    expect(
      await board.acceptArtifact(lease, {
        taskId,
        attemptId: lease.attemptId,
        scopeRevision: 1,
        claims: [{ text: "代码材料声明调用等待上限", evidence: [code.ref] }],
        evidence: [code.ref],
        openQuestions: [],
      }),
    ).toBe("stale");
    expect(
      (
        await pool.query("SELECT 1 FROM task_artifacts WHERE task_id=$1", [
          taskId,
        ])
      ).rowCount,
    ).toBe(0);
  },
);

async function publicAfterRevocation(
  actor: string,
  incident: string,
  id: string,
  expectedHistory: number,
) {
  const output = await new TeamInvestigations(pool).get(actor, incident, id);
  expect(output.status).toBe("waiting_user");
  expect(output.report.facts).toEqual([]);
  expect(output.report.missing).toContainEqual(expect.stringContaining("授权"));
  expect(output.history).toHaveLength(expectedHistory);
  expect(output.history).toMatchObject(
    output.history.map(() => ({
      status: "waiting_user",
      sourceAvailable: false,
      report: { facts: [] },
    })),
  );
  const stored = (
    await pool.query(
      "SELECT status,report,source_withdrawn FROM investigation_report_history WHERE investigation_id=$1",
      [id],
    )
  ).rows;
  expect(stored).toMatchObject(
    stored.map(() => ({
      status: "waiting_user",
      source_withdrawn: true,
      report: { facts: [] },
    })),
  );
  return output;
}

test.each([
  "finish-actor-revoked",
  "finish-incident-closed",
  "finish-source-disabled",
  "finish-source-revised",
])("a valid terminal primary reply cannot publish after %s", async (mode) => {
  const { id, actor, incident, tasks, ledger, trace } = await run(mode);
  expect(trace.at(-1).delegation.report.facts).toHaveLength(2);
  expect(tasks.map((task) => task.status)).toEqual(["succeeded", "succeeded"]);
  expect(ledger.every((attempt) => attempt.status === "settled")).toBe(true);
  const expectedCalls = mode.startsWith("finish-source") ? 5 : 4;
  expect(ledger).toHaveLength(expectedCalls);
  const output = await publicAfterRevocation(actor, incident, id, 1);
  expect(output.cost.settled).toBe(String(expectedCalls * 16));
});

test.each(["recover-actor-revoked", "recover-source-revoked"])(
  "startup recovery cannot publish a validated primary reply after %s",
  async (mode) => {
    const { id, actor, incident, tasks, ledger, result } = await run(mode);
    expect(result.status).toBe("completed");
    await pool.query(
      "UPDATE investigations SET status='running',report=NULL WHERE id=$1",
      [id],
    );
    await pool.query(
      "DELETE FROM investigation_report_history WHERE investigation_id=$1",
      [id],
    );
    await new StartupRecovery(pool, async (session) => {
      if (session !== "investigation-" + id + "-r1")
        return { state: "missing" };
      if (mode === "recover-actor-revoked")
        await pool.query(
          "UPDATE team_members SET role='viewer' WHERE project_id=$1",
          [result.scope.project],
        );
      else
        await pool.query(
          "UPDATE data_sources s SET revision=s.revision+1 FROM investigation_sources b WHERE b.source_id=s.id AND b.investigation_id=$1",
          [id],
        );
      return { state: "completed", report: result.report };
    }).recover();
    const output = await publicAfterRevocation(actor, incident, id, 1);
    expect(output.cost.settled).toBe(result.cost.settled);
    const saved = (
      await pool.query(
        "SELECT id AS task_id FROM tasks t JOIN task_artifacts a ON a.task_id=t.id WHERE a.valid AND t.investigation_id=$1",
        [id],
      )
    ).rows;
    expect(saved.map((artifact) => artifact.task_id).sort()).toEqual(
      tasks.map((task) => task.id).sort(),
    );
    const fees = (
      await pool.query(
        "SELECT count(*)::int AS n FROM budget_attempts WHERE account_id=$1",
        [id],
      )
    ).rows[0].n;
    expect(fees).toBe(ledger.length);
  },
);
