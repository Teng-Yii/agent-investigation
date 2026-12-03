import { test, expect } from "vitest";
import {
  parseSourceConfig,
  parseCollectionRequest,
  sourceEnvironment,
} from "../../packages/investigation/src/sources/config";
const logs = {
  kind: "ssh-logs",
  ssh: { alias: "team-logs" },
  currentPath: "/var/log/service/app.log",
  archivePatterns: ["/var/log/service/app.log.*.gz"],
  timezone: "UTC",
};
test("source config accepts explicit local bindings but never inline credentials", () => {
  expect(parseSourceConfig(logs)).toEqual(logs);
  expect(() => parseSourceConfig({ ...logs, password: "secret" })).toThrow();
  expect(() =>
    parseSourceConfig({ ...logs, ssh: { alias: "-oProxyCommand=bad" } }),
  ).toThrow();
  expect(() =>
    parseSourceConfig({ ...logs, currentPath: "/var/log/../private" }),
  ).toThrow();
  expect(() =>
    parseSourceConfig({ ...logs, timezone: "not-a-zone" }),
  ).toThrow();
});
test("MCP endpoints and tool grants are explicit; generic environment secrets cannot be bound", () => {
  const c = {
    kind: "mcp",
    url: "https://mcp.example.test/api",
    allowedTools: ["logs.search"],
    bearerBinding: "INVESTIGATION_SOURCE_SECRET_LOGS",
  };
  expect(parseSourceConfig(c)).toEqual(c);
  for (const url of [
    "http://remote.example.test/mcp",
    "https://user:secret@example.test/mcp",
    "https://example.test/mcp?token=x",
  ])
    expect(() => parseSourceConfig({ ...c, url })).toThrow();
  expect(() =>
    parseSourceConfig({ ...c, bearerBinding: "DEEPSEEK_API_KEY" }),
  ).toThrow();
  expect(() => parseSourceConfig({ ...c, allowedTools: [] })).toThrow();
});
test("query windows and database filters are bounded and no SQL is accepted", () => {
  const request = {
    kind: "logs",
    query: "request-17",
    timeStart: "2026-11-17T00:00:00Z",
    timeEnd: "2026-11-17T01:00:00Z",
    includeArchives: true,
  };
  expect(parseCollectionRequest(logs, request)).toEqual(request);
  expect(() =>
    parseCollectionRequest(logs, {
      ...request,
      timeEnd: "2026-12-17T01:00:00Z",
    }),
  ).toThrow();
  const db = {
    kind: "ssh-postgres",
    ssh: { alias: "db" },
    remoteHost: "127.0.0.1",
    remotePort: 5432,
    database: "test",
    username: "reader",
    passwordBinding: "INVESTIGATION_SOURCE_SECRET_DB",
    tables: [
      {
        schema: "public",
        name: "requests",
        columns: ["id", "status"],
        filterColumns: ["id"],
      },
    ],
  };
  expect(
    parseCollectionRequest(db, {
      kind: "database",
      table: "public.requests",
      filters: [{ column: "id", op: "eq", value: "quote'; DELETE" }],
      limit: 10,
    }),
  ).toMatchObject({ limit: 10 });
  expect(() =>
    parseCollectionRequest(db, {
      kind: "database",
      sql: "DELETE FROM requests",
      limit: 10,
    }),
  ).toThrow();
  expect(() =>
    parseCollectionRequest(db, {
      kind: "database",
      table: "public.private",
      filters: [],
      limit: 10,
    }),
  ).toThrow();
  expect(() =>
    parseCollectionRequest(db, {
      kind: "database",
      table: "public.requests",
      filters: [{ column: "status", op: "eq", value: 1 }],
      limit: 10,
    }),
  ).toThrow();
});
test("only source credential bindings are forwarded to runtime", () => {
  expect(
    sourceEnvironment({
      DEEPSEEK_API_KEY: "model-secret",
      PATH: "/bin",
      INVESTIGATION_SOURCE_SECRET_DB: "test-secret",
    }),
  ).toEqual({ INVESTIGATION_SOURCE_SECRET_DB: "test-secret" });
});
