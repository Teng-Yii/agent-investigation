import { beforeAll, afterAll, test, expect } from "vitest";
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { TeamDirectory } from "../../packages/investigation/src/team/access.js";
import { IncidentService } from "../../packages/investigation/src/team/incidents.js";
import { SourceService } from "../../packages/investigation/src/sources/service.js";
import { roleMaterials } from "../../packages/investigation/src/tasks/report-contract.js";
import { MaterialStore } from "../../packages/investigation/src/materials/store.js";
import {
  SourceError,
  type SourceAdapter,
  type SourceConfig,
  type CollectedEvidence,
} from "../../packages/investigation/src/sources/types.js";
const schema = "target_service_" + randomUUID().replaceAll("-", "");
const admin = new Pool({
  connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
});
const pool = new Pool({
  connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
  options: `-c search_path=${schema},public`,
});
const actor = randomUUID();
let project: string;
beforeAll(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`);
  await applyAllMigrations(pool);
  await pool.query(
    "INSERT INTO team_users(id,username,display_name,password_hash,is_admin) VALUES($1,'owner','fixture','fixture',true)",
    [actor],
  );
  project = await new TeamDirectory(pool).createProject(actor, "目标取证夹具");
});
afterAll(async () => {
  await pool.end();
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin.end();
});
async function collect(
  config: SourceConfig,
  request: unknown,
  evidence: CollectedEvidence,
  env: Record<string, string> = {},
) {
  const adapter: SourceAdapter = {
    check: async () => ({ ready: true, capabilities: [] }),
    collect: async () => evidence,
  };
  const service = new SourceService(pool, { [config.kind]: adapter }, env);
  const source = await service.save(actor, project, {
    name: "fixture",
    environment: "test",
    enabled: true,
    config,
  });
  const incident = await new IncidentService(pool).create(actor, project, {
    title: "目标取证",
    impact: "合成",
    service: "fixture",
    environment: "test",
    version: "v1",
    severity: "P3",
    ownerId: actor,
    occurredAt: "2026-11-18T00:00:00Z",
  });
  try {
    const result = await service.collect(actor, incident, {
      sourceId: source.id,
      requestKey: randomUUID(),
      request,
    });
    return {
      result,
      material: await new MaterialStore(pool).get(result.materialId),
    };
  } finally {
    service.close();
  }
}
test("repository code is a code artifact while indexes/docs never become a log worker input", async () => {
  const config = {
    kind: "repository" as const,
    location: "/tmp/authorized-repo",
  };
  const code = await collect(
    config,
    { kind: "repository", action: "read", path: "src/main.ts" },
    {
      text: "export const status = 200;",
      materialKind: "code",
      truncated: false,
      metadata: { commit: "a".repeat(40), path: "src/main.ts" },
    },
  );
  expect(code.material.kind).toBe("code");
  expect(code.result.metadata.details.commit).toBe("a".repeat(40));
  const index = await collect(
    config,
    { kind: "repository", action: "list" },
    {
      text: "src/main.ts",
      materialKind: "code",
      truncated: false,
      metadata: { files: ["src/main.ts"] },
    },
  );
  expect(index.material.kind).toBe("document");
  const input = [
    {
      id: index.material.id,
      name: index.material.name,
      kind: index.material.kind,
      ref: index.result.ref,
      preview: index.result.preview,
    },
  ];
  expect(roleMaterials(input, "log")).toEqual([]);
});
test("JSON API snapshot retains exact large IDs and source lines through service and material storage", async () => {
  const text =
    '{\n  "incident_id": 12345678901234567890,\n  "email": "reader@example.com",\n  "count": 2\n}';
  const { material } = await collect(
    { kind: "web", url: "https://example.com/api" },
    { kind: "web" },
    {
      text,
      materialKind: "document",
      truncated: false,
      metadata: {
        url: "https://example.com/api",
        contentType: "application/json",
      },
    },
  );
  const body = material.content.split("\n").slice(4).join("\n");
  expect(body).toContain("12345678901234567890");
  expect(body).not.toContain("reader@example.com");
  expect(body.split("\n")).toHaveLength(text.split("\n").length);
  expect(() => JSON.parse(body)).not.toThrow();
});
test("reflected Authorization header, payload and Basic password are removed before persistence", async () => {
  const raw = "reader:fixture-only-password",
    payload = Buffer.from(raw).toString("base64"),
    header = "Basic " + payload;
  const { material, result } = await collect(
    {
      kind: "repository",
      location: "https://example.com/repo.git",
      authorizationBinding: "INVESTIGATION_SOURCE_SECRET_GIT",
    },
    { kind: "repository", action: "read", path: "src/main.ts" },
    {
      text: JSON.stringify({
        one: header,
        two: payload,
        three: "fixture-only-password",
        id: "kept",
      }),
      materialKind: "code",
      truncated: false,
      metadata: { echo: payload },
    },
    { INVESTIGATION_SOURCE_SECRET_GIT: header },
  );
  for (const secret of [header, payload, "fixture-only-password"]) {
    expect(material.content).not.toContain(secret);
    expect(JSON.stringify(result)).not.toContain(secret);
  }
});
test.each(["body", "metadata"])(
  "a credential in a %s field name fails without publishing ambiguous or sensitive evidence",
  async (where) => {
    const secret = "synthetic-field-name";
    const fields = {
      [secret + ".token"]: "synthetic",
      "[REDACTED].token": "distinct",
    };
    const before = (await pool.query("SELECT count(*) FROM materials")).rows[0]
      .count;
    await expect(
      collect(
        {
          kind: "web",
          url: "https://example.com/api",
          bearerBinding: "INVESTIGATION_SOURCE_SECRET_FIXTURE",
        },
        { kind: "web" },
        {
          text: where === "body" ? JSON.stringify(fields) : "safe",
          truncated: false,
          metadata: where === "metadata" ? { labels: fields } : {},
        },
        { INVESTIGATION_SOURCE_SECRET_FIXTURE: secret },
      ),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(
      (await pool.query("SELECT count(*) FROM materials")).rows[0].count,
    ).toBe(before);
  },
);
test.each([2500, 19500])(
  "JSON strings of %i characters retain exact source lines and a readable reference",
  async (length) => {
    const text = JSON.stringify({ detail: "x".repeat(length), count: 2 });
    const { material, result } = await collect(
      { kind: "web", url: "https://example.com/api" },
      { kind: "web" },
      {
        text,
        materialKind: "document",
        truncated: false,
        metadata: { contentType: "application/json" },
      },
    );
    expect(material.content.split("\n").slice(4).join("\n")).toBe(text);
    expect(await new MaterialStore(pool).readEvidence(result.ref)).toBe(text);
  },
);
test("an oversized native source line fails without publishing a broken or partial JSON snapshot", async () => {
  const before = (await pool.query("SELECT count(*) FROM materials")).rows[0]
    .count;
  await expect(
    collect(
      { kind: "web", url: "https://example.com/api" },
      { kind: "web" },
      {
        text: JSON.stringify({ detail: "x".repeat(20001) }),
        materialKind: "document",
        truncated: false,
        metadata: {},
      },
    ),
  ).rejects.toThrow("单行超过");
  expect(
    (await pool.query("SELECT count(*) FROM materials")).rows[0].count,
  ).toBe(before);
});
test("native web authentication failures give a safe actionable hint without reflecting upstream text", async () => {
  const adapter: SourceAdapter = {
    check: async () => {
      throw new SourceError(
        "UNAVAILABLE",
        "private upstream response",
        "authentication",
      );
    },
    collect: async () => {
      throw Error("unused");
    },
  };
  const service = new SourceService(pool, { web: adapter });
  try {
    const source = await service.save(actor, project, {
      name: "protected",
      environment: "test",
      enabled: true,
      config: { kind: "web", url: "https://example.com/platform" },
    });
    await expect(
      service.check(actor, project, source.id, randomUUID()),
    ).rejects.toThrow("目标需要登录");
  } finally {
    service.close();
  }
});
