import { afterAll, beforeAll, expect, test } from "vitest";
import { Pool } from "pg";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { build } from "esbuild";
import { randomUUID } from "node:crypto";
import {
  localSshFixture,
  sshEnvironmentProbe,
} from "../support/ssh-source-fixture";
import { sshPostgresAdapter } from "../../packages/investigation/src/sources/ssh-postgres";
import type {
  CollectionContext,
  CollectionRequest,
  SshPostgresConfig,
} from "../../packages/investigation/src/sources/types";
let fixture: Awaited<ReturnType<typeof localSshFixture>>;
const suffix = randomUUID().replaceAll("-", "").slice(0, 12);
const schema = `ssh_source_${suffix}`;
const role = `ssh_reader_${suffix}`;
const password = randomUUID();
const admin = new Pool({
  connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
});
let config: SshPostgresConfig;
const context = (
  overrides: Partial<CollectionContext["limits"]> = {},
  signal = new AbortController().signal,
): CollectionContext => ({
  signal,
  resolveSecret: (binding) => {
    if (binding !== "fixture-password") throw Error("Unexpected secret");
    return password;
  },
  limits: {
    timeoutMs: 5000,
    maxBytes: 8192,
    maxRows: 100,
    maxFiles: 8,
    maxScanBytes: 100000,
    ...overrides,
  },
});
const request = (): CollectionRequest => ({
  kind: "database",
  table: `${schema}.events`,
  filters: [{ column: "id", op: "gte", value: 1 }],
  limit: 10,
});
beforeAll(async () => {
  const target = await admin.query("SELECT current_database() AS name");
  if (target.rows[0].name !== "investigation_test")
    throw Error("Unexpected controlled test database");
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.query(
    `CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}'`,
  );
  await admin.query(
    `CREATE TABLE ${schema}.events(id integer, marker text, hidden text)`,
  );
  await admin.query(
    `INSERT INTO ${schema}.events VALUES (1, 'observed event', 'private hidden'), (2, 'second event', 'hidden too'), (3, repeat('界',10000), 'huge')`,
  );
  await admin.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
  await admin.query(`GRANT SELECT ON ${schema}.events TO ${role}`);
  fixture = await localSshFixture();
  config = {
    kind: "ssh-postgres",
    ssh: fixture.ssh,
    remoteHost: "127.0.0.1",
    remotePort: 55439,
    database: "investigation_test",
    username: role,
    passwordBinding: "fixture-password",
    tables: [
      {
        schema,
        name: "events",
        columns: ["id", "marker"],
        filterColumns: ["id", "marker"],
      },
    ],
  };
});
afterAll(async () => {
  await fixture?.close();
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.query(`DROP ROLE IF EXISTS ${role}`);
  await admin.end();
});
test("SSH-forwarded structured SELECT returns only allowed columns", async () => {
  const result = await sshPostgresAdapter.collect(
    config,
    { ...request(), filters: [{ column: "id", op: "eq", value: 1 }] },
    context(),
  );
  expect(result.text).toContain("observed event");
  expect(result.text).not.toContain("private hidden");
  expect(result.metadata).toMatchObject({ rows: 1, readOnly: true });
  expect(result.truncated).toBe(false);
});
test("values are parameterized and unknown tables or filter columns are rejected", async () => {
  const result = await sshPostgresAdapter.collect(
    config,
    {
      ...request(),
      filters: [
        {
          column: "marker",
          op: "eq",
          value: "' OR TRUE; DROP TABLE events; --",
        },
      ],
    },
    context(),
  );
  expect(result.metadata.rows).toBe(0);
  await expect(
    sshPostgresAdapter.collect(
      config,
      { ...request(), table: "pg_catalog.pg_authid" },
      context(),
    ),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(
    sshPostgresAdapter.collect(
      config,
      {
        ...request(),
        filters: [{ column: "hidden", op: "eq", value: "private" }],
      },
      context(),
    ),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
});
test("row and UTF-8 byte caps report truncation", async () => {
  const capped = await sshPostgresAdapter.collect(
    config,
    request(),
    context({ maxRows: 1 }),
  );
  expect(capped.metadata.rows).toBe(1);
  expect(capped.truncated).toBe(true);
  const large = await sshPostgresAdapter.collect(
    config,
    { ...request(), filters: [{ column: "id", op: "eq", value: 3 }] },
    context({ maxBytes: 80 }),
  );
  expect(Buffer.byteLength(large.text)).toBeLessThanOrEqual(80);
  expect(large.truncated).toBe(true);
});
test("superuser and table-write-capable accounts are forbidden before data collection", async () => {
  await expect(
    sshPostgresAdapter.collect(
      { ...config, username: "postgres" },
      request(),
      context(),
    ),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await admin.query(`GRANT UPDATE(marker) ON ${schema}.events TO ${role}`);
  try {
    await expect(
      sshPostgresAdapter.collect(config, request(), context()),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  } finally {
    await admin.query(`REVOKE UPDATE(marker) ON ${schema}.events FROM ${role}`);
  }
});
test("connection check verifies the read-only account and configured table access", async () => {
  await expect(
    sshPostgresAdapter.check(config, context()),
  ).resolves.toMatchObject({ ready: true, capabilities: ["database"] });
});
test("cancellation closes a blocked database query and its tunnel", async () => {
  const lock = await admin.connect();
  await lock.query("BEGIN");
  await lock.query(`LOCK TABLE ${schema}.events IN ACCESS EXCLUSIVE MODE`);
  const controller = new AbortController();
  try {
    const operation = sshPostgresAdapter.collect(
      config,
      request(),
      context({}, controller.signal),
    );
    const pending = expect(operation).rejects.toMatchObject({
      code: "CANCELLED",
    });
    let waiting = false;
    for (let attempt = 0; attempt < 100; attempt++) {
      const state = await admin.query(
        "SELECT count(*)::int AS count FROM pg_stat_activity WHERE usename=$1 AND wait_event_type='Lock'",
        [role],
      );
      if (state.rows[0].count > 0) {
        waiting = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(waiting).toBe(true);
    controller.abort();
    await pending;
  } finally {
    await lock.query("ROLLBACK");
    lock.release();
  }
  const connections = await admin.query(
    "SELECT count(*)::int AS count FROM pg_stat_activity WHERE usename=$1 AND state='active'",
    [role],
  );
  expect(connections.rows[0].count).toBe(0);
});

test("database SSH process receives neither model nor database credentials in its environment", async () => {
  const { bin, observation } = await sshEnvironmentProbe(fixture.dir);
  const modulePath = join(fixture.dir, "database-adapter.cjs");
  await build({
    entryPoints: ["packages/investigation/src/sources/ssh-postgres.ts"],
    outfile: modulePath,
    bundle: true,
    platform: "node",
    format: "cjs",
    logLevel: "silent",
  });
  const result = await promisify(execFile)(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { createRequire } from 'node:module';
    const { sshPostgresAdapter } = createRequire(import.meta.url)(process.argv[1]);
    try {
      const result = await sshPostgresAdapter.check(JSON.parse(process.argv[2]), {
        signal: new AbortController().signal,
        limits: ${JSON.stringify(context().limits)},
        resolveSecret() { return process.env.INVESTIGATION_SOURCE_SECRET_FIXTURE_PASSWORD; }
      });
      console.log(JSON.stringify(result));
    } catch(error) { console.log(JSON.stringify({ready:false,code:error.code})); }
  `,
      modulePath,
      JSON.stringify(config),
    ],
    {
      timeout: 7000,
      env: {
        PATH: `${bin}:/usr/bin:/bin`,
        HOME: fixture.dir,
        DEEPSEEK_API_KEY: "fixture-model-key",
        INVESTIGATION_SOURCE_SECRET_OTHER: "fixture-unrelated-source-key",
        INVESTIGATION_SOURCE_SECRET_FIXTURE_PASSWORD: password,
      },
    },
  );
  expect(JSON.parse(result.stdout)).toMatchObject({
    ready: true,
    capabilities: ["database"],
  });
  expect((await readFile(observation, "utf8")).trim()).toBe(
    "absent absent absent",
  );
});
