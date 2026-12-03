import { sourceEnvironment } from "../../packages/investigation/src/sources/config";
import { test, expect } from "vitest";
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DeepSeekHarness } from "@deepseek-ai/dsh-sdk-client";
import { sourceMcpFixture } from "../support/source-mcp-fixture.mjs";
import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { TeamDirectory } from "../../packages/investigation/src/team/access";
import { IncidentService } from "../../packages/investigation/src/team/incidents";
import { TeamInvestigations } from "../../packages/investigation/src/team/investigations";
import { TeamBudget } from "../../packages/investigation/src/team/budget";
import { SourceService } from "../../packages/investigation/src/sources/service";
import { MaterialStore } from "../../packages/investigation/src/materials/store";
async function webFixture() {
  const calls: { name: string }[] = [];
  const http = createServer((request, response) => {
    calls.push({ name: request.method + " " + request.url });
    if (request.method !== "GET" || request.url !== "/observations") {
      response.writeHead(404).end();
      return;
    }
    response.setHeader("Content-Type", "text/plain; charset=utf-8");
    response.end("request=r817 trace=t-7c93 inventory_rpc_ms=3020 status=504");
  }).listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  if (!address || typeof address === "string")
    throw Error("Missing fixture port");
  return {
    url: `http://127.0.0.1:${address.port}/observations`,
    calls,
    close: () =>
      new Promise<void>((resolve, reject) =>
        http.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}
test.each(["mcp", "web"] as const)(
  "real dsh reads and cites a persisted snapshot from only an authorized %s source",
  runSourceAgent,
);
async function runSourceAgent(kind: "mcp" | "web") {
  const schema = "source_agent_" + randomUUID().replaceAll("-", ""),
    dir = await mkdtemp(join(tmpdir(), "source-agent-"));
  const admin = new Pool({
      connectionString:
        "postgres://postgres@127.0.0.1:55439/investigation_test",
    }),
    pool = new Pool({
      connectionString:
        "postgres://postgres@127.0.0.1:55439/investigation_test",
      options: `-c search_path=${schema},public`,
    });
  const secret = "source-test-" + randomUUID();
  const server =
    kind === "web"
      ? await webFixture()
      : await sourceMcpFixture({ token: secret });
  let harness: DeepSeekHarness | undefined;
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await applyAllMigrations(pool);
    const actor = randomUUID();
    await pool.query(
      "INSERT INTO team_users(id,username,display_name,password_hash,is_admin) VALUES($1,'owner','owner','fixture',true)",
      [actor],
    );
    const project = await new TeamDirectory(pool).createProject(
      actor,
      "源采集测试",
    );
    const incident = await new IncidentService(pool).create(actor, project, {
      title: "缺口补查",
      impact: "合成",
      service: "orders",
      environment: "test",
      version: "v1",
      severity: "P2",
      ownerId: actor,
      occurredAt: "2026-11-17T00:00:00Z",
    });
    const source = await new SourceService(pool).save(actor, project, {
      name: "受控来源",
      environment: "test",
      enabled: true,
      config:
        kind === "web"
          ? { kind, url: server.url }
          : {
              kind: "mcp",
              url: server.url,
              bearerBinding: "INVESTIGATION_SOURCE_SECRET_TEST",
              allowedTools: ["read_events"],
            },
    });
    await new TeamBudget(pool).createPeriod(
      actor,
      "source-agent",
      "1000000",
      12,
    );
    const service = new TeamInvestigations(pool, {
      run: async () => {
        throw Error("unused");
      },
      cancel: async () => {},
    });
    const id = await service.create(actor, incident, {
      requestKey: randomUUID(),
      question:
        kind === "web"
          ? "请从订单观测入口核对 r817 的耗时"
          : "读取r1事件并核对超时证据",
      materialIds: [],
      sourceIds: [source.id],
      budgetUnits: "100000",
      strategy: "dynamic-single",
      contextMode: "native",
      period: "source-agent",
    });
    const input = join(dir, "input.json"),
      output = join(dir, "result.json"),
      trace = join(dir, "trace.jsonl"),
      patch = join(dir, "patch.yml");
    await writeFile(input, JSON.stringify({ id }));
    await writeFile(
      patch,
      "- insert:\n    - id: source-agent-fixture\n      name: " +
        JSON.stringify(resolve("tests/support/source-agent-plugin.mjs")) +
        "\n",
    );
    harness = new DeepSeekHarness({
      profile: "sdk-minimal",
      dshHome: join(dir, "home"),
      processCwd: dir,
      patches: [resolve("profiles/investigation.patch.yml"), patch],
      env: {
        ...sourceEnvironment({
          INVESTIGATION_SOURCE_SECRET_TEST: secret,
          DEEPSEEK_API_KEY: "must-not-be-forwarded",
        }),
        PATH: process.env.PATH,
        HOME: dir,
        SOURCE_SCHEMA: schema,
        SOURCE_INPUT: input,
        SOURCE_RESULT: output,
        SOURCE_TRACE: trace,
      },
      initializeTimeoutMs: 15000,
      requestTimeoutMs: 15000,
    });
    await harness.start();
    let result;
    for (let i = 0; i < 400; i++) {
      try {
        result = JSON.parse(await readFile(output, "utf8"));
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(result?.error).toBeUndefined();
    expect(result?.status).toBe("partial");
    expect(result.report.facts).toHaveLength(1);
    const ref = result.report.facts[0].evidence[0],
      evidence = await new MaterialStore(pool).readEvidence(ref);
    expect(evidence).toContain(
      kind === "web"
        ? "request=r817 trace=t-7c93 inventory_rpc_ms=3020 status=504"
        : "request=r1 status=504",
    );
    expect(evidence).not.toContain("fixture-hidden");
    expect(evidence).not.toContain("fixture@example.test");
    expect(server.calls.map((c: { name: string }) => c.name)).toEqual(
      kind === "web"
        ? ["GET /observations", "GET /observations"]
        : ["read_events"],
    );
    const persisted = (
      await pool.query(
        "SELECT i.material_ids,s.material_ids AS bound FROM investigations i JOIN investigation_sessions s ON s.investigation_id=i.id WHERE i.id=$1",
        [id],
      )
    ).rows[0];
    expect(persisted.material_ids).toContain(ref.materialId);
    expect(persisted.bound).toContain(ref.materialId);
    const capture = (
      await new SourceService(pool).collections(actor, incident)
    )[0];
    expect(capture.status).toBe("completed");
    expect(capture.material_id).toBe(ref.materialId);
    const requests = (await readFile(trace, "utf8"))
      .trim()
      .split("\n")
      .map(JSON.parse);
    expect(requests).toHaveLength(5);
    if (kind === "web") {
      const first = JSON.stringify(requests[0].messages);
      expect(first).not.toContain("t-7c93");
      const collect = requests[0].tools.find(
        (t: { name: string }) => t.name === "source_collect",
      );
      const branches = collect.parameters.properties.request.oneOf;
      const web = branches.find((b: any) =>
        b.properties.kind.enum.includes("web"),
      );
      expect(Object.keys(web.properties).sort()).toEqual([
        "action",
        "kind",
        "path",
      ]);
      expect(web.properties.action.enum).toEqual(["read"]);
      expect(web.required).toEqual(["kind"]);
      expect(web.additionalProperties).toBe(false);
      expect(result.report.facts[0].text).toContain("t-7c93");
      expect(ref.materialId).not.toBe(source.id);
    } else expect(JSON.stringify(requests)).not.toContain(server.url);
    expect(JSON.stringify(requests)).not.toContain(secret);
    expect(JSON.stringify(requests)).not.toContain("delete_events");
    expect(new Set(requests.map((r) => r.sessionId)).size).toBe(1);
  } finally {
    await harness?.close();
    await server.close();
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
    await rm(dir, { recursive: true, force: true });
  }
}
