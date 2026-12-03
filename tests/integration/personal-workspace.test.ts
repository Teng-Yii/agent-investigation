import { beforeAll, afterAll, expect, test } from "vitest";
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { PersonalWorkspace } from "../../packages/investigation/src/personal/workspace.js";
import { TeamDirectory } from "../../packages/investigation/src/team/access.js";

const schema = "personal_" + randomUUID().replaceAll("-", "");
const admin = new Pool({
  connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
});
const pool = new Pool({
  connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
  options: `-c search_path=${schema},public`,
});
const actor = randomUUID(),
  viewer = randomUUID(),
  outsider = randomUUID();
beforeAll(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`);
  await applyAllMigrations(pool);
  for (const [id, isAdmin] of [
    [actor, true],
    [viewer, false],
    [outsider, false],
  ])
    await pool.query(
      "INSERT INTO team_users(id,username,display_name,password_hash,is_admin) VALUES($1::uuid,$1::text,'fixture','not-a-login-hash',$2)",
      [id, isAdmin],
    );
});
afterAll(async () => {
  await pool.end();
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin.end();
});

test("concurrent bootstrap reuses one workspace and one synthetic budget without changing prior projects", async () => {
  const old = await new TeamDirectory(pool).createProject(
    actor,
    "existing project",
  );
  const service = new PersonalWorkspace(pool, "demo");
  const [a, b] = await Promise.all([
    service.ensure(actor),
    service.ensure(actor),
  ]);
  expect(a.projectId).toBe(b.projectId);
  expect(a.projectId).not.toBe(old);
  expect(a.demoPeriod).toBe(b.demoPeriod);
  expect(a.projects.some((p) => p.id === old)).toBe(true);
  expect(
    (await pool.query("SELECT count(*)::int AS n FROM personal_workspaces"))
      .rows[0].n,
  ).toBe(1);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM team_budget_periods WHERE synthetic",
      )
    ).rows[0].n,
  ).toBe(1);
  await pool.query("UPDATE budget_accounts SET closed=true WHERE id=$1", [
    "team-" + a.demoPeriod,
  ]);
  await service.ensure(actor);
  expect(
    (
      await pool.query("SELECT closed FROM budget_accounts WHERE id=$1", [
        "team-" + a.demoPeriod,
      ])
    ).rows[0].closed,
  ).toBe(true);
});

test("manual and real modes never bootstrap a model authorization", async () => {
  for (const mode of ["manual", "real"] as const) {
    const u = randomUUID();
    await pool.query(
      "INSERT INTO team_users(id,username,display_name,password_hash,is_admin) VALUES($1::uuid,$1::text,'fixture','not-a-login-hash',true)",
      [u],
    );
    const before = (
      await pool.query("SELECT count(*)::int AS n FROM budget_accounts")
    ).rows[0].n;
    const result = await new PersonalWorkspace(pool, mode).ensure(u);
    expect(result.demoPeriod).toBeNull();
    expect(
      (await pool.query("SELECT count(*)::int AS n FROM budget_accounts"))
        .rows[0].n,
    ).toBe(before);
  }
});

test("members retain their authorized workspace without gaining admin or synthetic budgets", async () => {
  const own = await new PersonalWorkspace(pool, "demo").ensure(actor);
  await new TeamDirectory(pool).setMember(
    actor,
    own.projectId,
    viewer,
    "viewer",
  );
  const result = await new PersonalWorkspace(pool, "demo").ensure(viewer);
  expect(result.projectId).toBe(own.projectId);
  expect(result.demoPeriod).toBeNull();
  expect(result.projects[0].role).toBe("viewer");
  expect(
    (await new PersonalWorkspace(pool, "demo").ensure(outsider)).projectId,
  ).toBe("");
});

test("draft retries are atomic and mismatched payloads are rejected", async () => {
  const service = new PersonalWorkspace(pool, "demo");
  const own = await service.ensure(actor);
  const input = {
    projectId: own.projectId,
    requestKey: randomUUID(),
    question: "Inspect a saved error",
    environment: "local",
    version: "unspecified",
    timeStart: "2026-11-17T00:00:00Z",
  };
  const [a, b] = await Promise.all([
    service.draft(actor, input),
    service.draft(actor, input),
  ]);
  expect(a).toBe(b);
  expect(
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM personal_draft_requests WHERE actor_id=$1 AND request_key=$2",
        [actor, input.requestKey],
      )
    ).rows[0].n,
  ).toBe(1);
  await expect(
    service.draft(actor, { ...input, question: "different" }),
  ).rejects.toThrow(/幂等|不同|冲突/);
  const rows = await service.history(actor, own.projectId);
  expect(rows.find((r) => r.id === a)).toMatchObject({
    question: input.question,
    investigation_id: null,
  });
});

test("viewer and outsider cannot create a draft or read a foreign history", async () => {
  const service = new PersonalWorkspace(pool, "demo");
  const own = await service.ensure(actor);
  const input = {
    projectId: own.projectId,
    requestKey: randomUUID(),
    question: "x",
    environment: "local",
    version: "unspecified",
    timeStart: "2026-11-17T00:00:00Z",
  };
  await expect(service.draft(viewer, input)).rejects.toThrow();
  await expect(service.draft(outsider, input)).rejects.toThrow();
  await expect(service.history(outsider, own.projectId)).rejects.toThrow();
  await pool.query("UPDATE team_users SET disabled=true WHERE id=$1", [
    outsider,
  ]);
  await expect(service.ensure(outsider)).rejects.toThrow();
});
