import { beforeAll, afterAll, test, expect } from "vitest";
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { TeamDirectory } from "../../packages/investigation/src/team/access";
import { IncidentService } from "../../packages/investigation/src/team/incidents";
import { SourceService } from "../../packages/investigation/src/sources/service";
import type { SourceAdapter } from "../../packages/investigation/src/sources/types";
const schema = "sources_" + randomUUID().replaceAll("-", "");
const admin = new Pool({
  connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
});
const pool = new Pool({
  connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
  options: `-c search_path=${schema},public`,
});
const directory = new TeamDirectory(pool),
  incidents = new IncidentService(pool);
let owner: string,
  member: string,
  viewer: string,
  outsider: string,
  project: string;
beforeAll(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`);
  await applyAllMigrations(pool);
  [owner, member, viewer, outsider] = Array.from({ length: 4 }, () =>
    randomUUID(),
  );
  for (const id of [owner, member, viewer, outsider])
    await pool.query(
      "INSERT INTO team_users(id,username,display_name,password_hash,is_admin) VALUES($1,$2,'fixture','disabled-fixture',$3)",
      [id, id, id === owner],
    );
  project = await directory.createProject(owner, "通用取证验收");
  await directory.setMember(owner, project, member, "member");
  await directory.setMember(owner, project, viewer, "viewer");
});
afterAll(async () => {
  await pool.end();
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin.end();
});
const config = {
  kind: "mcp",
  url: "http://127.0.0.1:8765/mcp",
  allowedTools: ["logs.read"],
  bearerBinding: "INVESTIGATION_SOURCE_SECRET_TEST",
};
const request = {
  kind: "mcp",
  tool: "logs.read",
  arguments: { requestId: "r1" },
};
const sourceInput = () => ({
  name: "共享日志",
  environment: "test",
  enabled: true,
  config,
});
async function incident() {
  return incidents.create(owner, project, {
    title: "取证",
    impact: "合成",
    service: "orders",
    environment: "test",
    version: "v1",
    severity: "P2",
    ownerId: member,
    occurredAt: "2026-11-17T00:00:00Z",
  });
}
function setup(adapter?: SourceAdapter) {
  let calls = 0;
  const a: SourceAdapter = adapter ?? {
    check: async () => ({ ready: true, capabilities: ["logs.read"] }),
    collect: async (_c, _r, ctx) => {
      calls++;
      return {
        text:
          "password=hidden\n" +
          ctx.resolveSecret("INVESTIGATION_SOURCE_SECRET_TEST") +
          "\nrequest=r1 status=504",
        truncated: false,
        metadata: { request: "r1" },
      };
    },
  };
  return {
    service: new SourceService(
      pool,
      { mcp: a },
      { INVESTIGATION_SOURCE_SECRET_TEST: "binding-value-not-for-model" },
    ),
    calls: () => calls,
  };
}
test("project admin configures sources; members see capabilities without connection or credential bindings", async () => {
  const { service } = setup();
  const source = await service.save(owner, project, sourceInput());
  await expect(
    service.save(member, project, sourceInput()),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  const list = await service.list(member, project, "test");
  expect(list.find((s) => s.id === source.id)?.config).toBeUndefined();
  expect(JSON.stringify(list)).not.toContain(
    "INVESTIGATION_SOURCE_SECRET_TEST",
  );
  await expect(service.list(outsider, project)).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  expect(
    (await service.list(owner, project)).find((s) => s.id === source.id)
      ?.config,
  ).toEqual(config);
});
test("collection is redacted, attributable and idempotent; viewers cannot collect", async () => {
  const { service, calls } = setup();
  const source = await service.save(owner, project, sourceInput()),
    id = await incident(),
    input = { sourceId: source.id, requestKey: randomUUID(), request };
  await expect(service.collect(viewer, id, input)).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  const first = await service.collect(member, id, input),
    again = await service.collect(member, id, input);
  expect(calls()).toBe(1);
  expect(again.materialId).toBe(first.materialId);
  const material = (
    await pool.query("SELECT * FROM materials WHERE id=$1", [first.materialId])
  ).rows[0];
  expect(material.content).toContain("status=504");
  expect(material.content).not.toContain("binding-value-not-for-model");
  expect(material.content).not.toContain("password=hidden");
  expect(material.content).toContain(source.id);
  expect(material.content).toContain("截断");
  expect(material.scope.environment).toBe("test");
  expect((await service.collections(viewer, id))[0].status).toBe("completed");
  await expect(
    service.collect(member, id, {
      ...input,
      request: { ...request, arguments: { requestId: "r2" } },
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
});
test("permission revoked during collection cancels or rejects publication", async () => {
  let entered!: () => void, finish!: () => void;
  const started = new Promise<void>((r) => (entered = r)),
    waiting = new Promise<void>((r) => (finish = r));
  const { service } = setup({
    check: async () => ({ ready: true, capabilities: [] }),
    collect: async () => {
      entered();
      await waiting;
      return { text: "private result", truncated: false, metadata: {} };
    },
  });
  const source = await service.save(owner, project, sourceInput()),
    id = await incident();
  const job = service.collect(member, id, {
    sourceId: source.id,
    requestKey: randomUUID(),
    request,
  });
  await started;
  await service.save(owner, project, {
    ...sourceInput(),
    id: source.id,
    revision: source.revision,
    enabled: false,
  });
  finish();
  await expect(job).rejects.toBeTruthy();
  expect(
    (
      await pool.query(
        "SELECT count(*)::int n FROM incident_materials WHERE incident_id=$1",
        [id],
      )
    ).rows[0].n,
  ).toBe(0);
  expect((await service.collections(owner, id))[0].status).not.toBe(
    "completed",
  );
});
test("abort reaches adapter and no incomplete snapshot is published", async () => {
  let entered!: () => void;
  const started = new Promise<void>((r) => (entered = r));
  let aborted = false;
  const { service } = setup({
    check: async () => ({ ready: true, capabilities: [] }),
    collect: async (_c, _r, ctx) => {
      entered();
      return new Promise((_, reject) =>
        ctx.signal.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(Error("fixture abort"));
          },
          { once: true },
        ),
      );
    },
  });
  const source = await service.save(owner, project, sourceInput()),
    id = await incident(),
    controller = new AbortController();
  const job = service.collect(
    member,
    id,
    { sourceId: source.id, requestKey: randomUUID(), request },
    controller.signal,
  );
  await started;
  controller.abort();
  await expect(job).rejects.toBeTruthy();
  expect(aborted).toBe(true);
  expect((await service.collections(owner, id))[0].status).toBe("cancelled");
});
test("environment and configured MCP tool are checked before remote operation", async () => {
  const { service, calls } = setup();
  const source = await service.save(owner, project, {
      ...sourceInput(),
      environment: "other",
    }),
    id = await incident();
  await expect(
    service.collect(member, id, {
      sourceId: source.id,
      requestKey: randomUUID(),
      request,
    }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(calls()).toBe(0);
});
test("project administrators cannot delegate the host's credentials without team administration", async () => {
  const { service } = setup();
  await directory.setMember(owner, project, member, "admin");
  try {
    await expect(
      service.save(member, project, sourceInput()),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  } finally {
    await directory.setMember(owner, project, member, "member");
  }
});
test("manual quota is durable and new request keys cannot bypass it", async () => {
  const { service, calls } = setup();
  const source = await service.save(owner, project, sourceInput()),
    id = await incident();
  for (let i = 0; i < 20; i++)
    await service.collect(member, id, {
      sourceId: source.id,
      requestKey: randomUUID(),
      request,
    });
  await expect(
    service.collect(member, id, {
      sourceId: source.id,
      requestKey: randomUUID(),
      request,
    }),
  ).rejects.toMatchObject({ code: "RATE_LIMITED" });
  expect(calls()).toBe(20);
});
test("actual SSH archived log becomes an attributable material through the service", async () => {
  const { localSshFixture } = await import("../support/ssh-source-fixture");
  const { writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const ssh = await localSshFixture();
  try {
    await writeFile(
      join(ssh.dir, "current.log"),
      "2026-11-18T00:00:00Z request=current\n",
    );
    await writeFile(
      join(ssh.dir, "archive.log"),
      "2026-11-17T00:30:00Z request=r1 status=504 password=hidden\n",
    );
    const service = new SourceService(pool),
      source = await service.save(owner, project, {
        name: "受控SSH",
        environment: "test",
        enabled: true,
        config: {
          kind: "ssh-logs",
          ssh: ssh.ssh,
          currentPath: join(ssh.dir, "current.log"),
          archivePatterns: [join(ssh.dir, "archive.log")],
          timezone: "UTC",
        },
      }),
      id = await incident();
    const result = await service.collect(member, id, {
      sourceId: source.id,
      requestKey: randomUUID(),
      request: {
        kind: "logs",
        query: "r1",
        timeStart: "2026-11-17T00:00:00Z",
        timeEnd: "2026-11-17T01:00:00Z",
        includeArchives: false,
      },
    });
    const m = (
      await pool.query("SELECT content FROM materials WHERE id=$1", [
        result.materialId,
      ])
    ).rows[0];
    expect(m.content).toContain("status=504");
    expect(m.content).not.toContain("password=hidden");
    expect(m.content).toContain("archive.log");
  } finally {
    await ssh.close();
  }
});
test("closing an incident during remote collection rejects late publication", async () => {
  let entered!: () => void, finish!: () => void;
  const started = new Promise<void>((r) => (entered = r)),
    waiting = new Promise<void>((r) => (finish = r));
  const { service } = setup({
    check: async () => ({ ready: true, capabilities: [] }),
    collect: async () => {
      entered();
      await waiting;
      return { text: "late event", truncated: false, metadata: {} };
    },
  });
  const source = await service.save(owner, project, sourceInput()),
    id = await incident();
  const job = service.collect(member, id, {
    sourceId: source.id,
    requestKey: randomUUID(),
    request,
  });
  await started;
  await pool.query("UPDATE incidents SET status='closed' WHERE id=$1", [id]);
  finish();
  await expect(job).rejects.toMatchObject({ code: "CONFLICT" });
  expect(
    (
      await pool.query(
        "SELECT count(*)::int n FROM incident_materials WHERE incident_id=$1",
        [id],
      )
    ).rows[0].n,
  ).toBe(0);
});
test("connection inspection is capped at the service boundary before model-visible schemas are saved", async () => {
  const { service } = setup({
    check: async () => ({ ready: true, capabilities: ["x".repeat(64001)] }),
    collect: async () => ({ text: "unused", truncated: false, metadata: {} }),
  });
  const source = await service.save(owner, project, sourceInput());
  await expect(
    service.check(member, project, source.id, randomUUID()),
  ).rejects.toBeTruthy();
  expect(
    (
      await pool.query(
        "SELECT status,metadata FROM source_collections WHERE source_id=$1",
        [source.id],
      )
    ).rows[0],
  ).toMatchObject({ status: "failed", metadata: null });
});
test("Agent collection pins run/session/config and enforces eight attempts across data sources", async () => {
  const { TeamBudget } = await import(
    "../../packages/investigation/src/team/budget"
  );
  const { TeamInvestigations } = await import(
    "../../packages/investigation/src/team/investigations"
  );
  const { teamDispatchAllowed } = await import(
    "../../packages/investigation/src/team/dispatch"
  );
  const { service, calls } = setup();
  const source = await service.save(owner, project, sourceInput()),
    id = await incident(),
    period = randomUUID();
  await new TeamBudget(pool).createPeriod(owner, period, "100000", 12);
  const inv = await new TeamInvestigations(pool, {
    run: async () => {
      throw Error("unused");
    },
    cancel: async () => {},
  }).create(member, id, {
    requestKey: randomUUID(),
    question: "按缺口采集",
    materialIds: [],
    sourceIds: [source.id],
    budgetUnits: "100000",
    strategy: "dynamic-single",
    contextMode: "native",
    period,
  });
  const runId = randomUUID(),
    sessionId = "source-test-" + randomUUID();
  await pool.query(
    "UPDATE investigations SET status='running',run_id=$2 WHERE id=$1",
    [inv, runId],
  );
  await pool.query(
    "INSERT INTO investigation_sessions(session_id,investigation_id,scope_revision,material_ids,run_id) VALUES($1,$2,1,'{}',$3)",
    [sessionId, inv, runId],
  );
  const binding = { investigationId: inv, runId, scopeRevision: 1, sessionId };
  await expect(
    service.collect(
      member,
      id,
      { sourceId: source.id, requestKey: randomUUID(), request },
      undefined,
      { ...binding, sessionId: "wrong-session" },
    ),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(calls()).toBe(0);
  for (let i = 0; i < 8; i++)
    await service.collect(
      member,
      id,
      { sourceId: source.id, requestKey: randomUUID(), request },
      undefined,
      binding,
    );
  await expect(
    service.collect(
      member,
      id,
      { sourceId: source.id, requestKey: randomUUID(), request },
      undefined,
      binding,
    ),
  ).rejects.toMatchObject({ code: "RATE_LIMITED" });
  expect(calls()).toBe(8);
  expect(
    (
      await pool.query(
        "SELECT cardinality(material_ids) AS n FROM investigations WHERE id=$1",
        [inv],
      )
    ).rows[0].n,
  ).toBe(8);
  expect(await teamDispatchAllowed(pool, inv)).toBe(true);
  await service.save(owner, project, {
    ...sourceInput(),
    id: source.id,
    revision: 1,
    enabled: false,
  });
  expect(await teamDispatchAllowed(pool, inv)).toBe(false);
  await expect(
    service.collect(
      member,
      id,
      { sourceId: source.id, requestKey: randomUUID(), request },
      undefined,
      binding,
    ),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(calls()).toBe(8);
});
test("a returned collection reference is readable even when the snapshot reaches its byte limit", async () => {
  const { MaterialStore } = await import(
    "../../packages/investigation/src/materials/store"
  );
  const { service } = setup({
    check: async () => ({ ready: true, capabilities: [] }),
    collect: async () => ({
      text: "测".repeat(22000),
      truncated: true,
      metadata: { rows: 1 },
    }),
  });
  const source = await service.save(owner, project, sourceInput()),
    id = await incident();
  const result = await service.collect(member, id, {
    sourceId: source.id,
    requestKey: randomUUID(),
    request,
  });
  const excerpt = await new MaterialStore(pool).readEvidence(result.ref);
  expect(excerpt.length).toBeGreaterThan(0);
  expect(excerpt.length).toBeLessThanOrEqual(20000);
  expect(excerpt).not.toContain("\ufffd");
});
test("redaction expansion cannot exceed the inspection result bound", async () => {
  const { service } = setup({
    check: async () => ({
      ready: true,
      capabilities: ["password=a ".repeat(5000)],
    }),
    collect: async () => ({ text: "unused", truncated: false, metadata: {} }),
  });
  const source = await service.save(owner, project, sourceInput());
  await expect(
    service.check(member, project, source.id, randomUUID()),
  ).rejects.toBeTruthy();
});
