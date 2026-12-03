import { afterAll, beforeAll, expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openTeamDatabase } from "../../scripts/team-database.mjs";
import { TeamRoutes } from "../../packages/investigation/src/team/routes.js";

let db: Awaited<ReturnType<typeof openTeamDatabase>>;
let routes: TeamRoutes;
let temporary: string;
const owner = randomUUID(),
  viewer = randomUUID(),
  outsider = randomUUID();
type Project = {
  id: string;
  name: string;
  role: string;
  repositorySourceId?: string;
  isPersonalDefault?: boolean;
};
const call = (
  actor: string,
  path: string,
  data?: Record<string, unknown>,
  query = "",
) =>
  routes.handle(
    actor,
    path,
    data ? "POST" : "GET",
    data ?? {},
    new URLSearchParams(query),
  );
const create = (input: Record<string, unknown>, actor = owner) =>
  call(actor, "personal/projects", input) as Promise<Project>;
const workspace = (actor = owner) =>
  call(actor, "personal/workspace", {}) as Promise<{
    projectId: string;
    projects: Project[];
  }>;
beforeAll(async () => {
  db = await openTeamDatabase({ e2e: true });
  routes = new TeamRoutes(db.pool);
  temporary = await mkdtemp(join(tmpdir(), "project-create-"));
  for (const [id, admin] of [
    [owner, true],
    [viewer, false],
    [outsider, false],
  ]) {
    await db.pool.query(
      "INSERT INTO team_users(id,username,display_name,password_hash,is_admin) VALUES($1::uuid,$1::text,'fixture','not-a-login-hash',$2)",
      [id, admin],
    );
  }
});
afterAll(async () => {
  await routes?.investigations.close();
  routes?.sources.close();
  if (temporary) await rm(temporary, { recursive: true, force: true });
  await db?.close();
});

test("project creation without a repository preserves the mapped workspace, existing incident links and memberships", async () => {
  const original = await workspace();
  const draft = (await call(owner, "personal/drafts", {
    projectId: original.projectId,
    requestKey: randomUUID(),
    question: "Historical incident",
    environment: "local",
    version: "v1",
    timeStart: "2026-11-20T00:00:00Z",
  })) as { id: string };
  const bare = await create({ name: "个人工作区", requestKey: randomUUID() });
  expect(bare).toEqual({
    id: expect.any(String),
    name: "个人工作区",
    role: "admin",
  });
  const updated = await workspace();
  expect(updated.projectId).toBe(original.projectId);
  expect(
    updated.projects.find((p) => p.id === original.projectId)
      ?.isPersonalDefault,
  ).toBe(true);
  expect(
    updated.projects.find((p) => p.id === bare.id)?.isPersonalDefault,
  ).toBeFalsy();
  expect(
    await call(
      owner,
      "personal/history",
      undefined,
      "projectId=" + original.projectId,
    ),
  ).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: draft.id })]),
  );
  expect(
    await call(owner, "personal/history", undefined, "projectId=" + bare.id),
  ).toEqual([]);
  expect(
    (
      await db.pool.query("SELECT 1 FROM data_sources WHERE project_id=$1", [
        bare.id,
      ])
    ).rowCount,
  ).toBe(0);
});

test("concurrent retries create a single project and source, authenticate before reuse, and ignore subsequent filesystem changes on replay", async () => {
  const target = join(temporary, "code");
  execFileSync("/usr/bin/git", ["init", "--quiet", "--template=", target]);
  const canonical = await realpath(target);
  const alias = join(temporary, "checkout");
  await symlink(target, alias);
  const input = {
    name: "Checkout",
    repository: alias,
    requestKey: randomUUID(),
  };
  const [first, second] = await Promise.all([create(input), create(input)]);
  expect(second).toEqual(first);
  expect(first.repositorySourceId).toEqual(expect.any(String));
  expect(await call(owner, `projects/${first.id}/sources`)).toEqual([
    expect.objectContaining({
      id: first.repositorySourceId,
      name: "code",
      kind: "repository",
      enabled: true,
      environment: "local",
      config: { kind: "repository", location: canonical },
    }),
  ]);
  await rm(alias);
  expect(await create(input)).toEqual(first);
  await expect(create({ ...input, name: "Changed" })).rejects.toMatchObject({
    code: "CONFLICT",
  });
  await expect(
    create({ ...input, repository: "https://example.invalid/other.git" }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await call(owner, `projects/${first.id}/members`, {
    userId: viewer,
    role: "viewer",
  });
  expect((await workspace(viewer)).projects).toEqual([
    expect.objectContaining({
      id: first.id,
      repositorySourceId: first.repositorySourceId,
      role: "viewer",
    }),
  ]);
  expect((await workspace(outsider)).projects).toEqual([]);
  for (const who of [viewer, outsider])
    await expect(create(input, who)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  expect(
    (await db.pool.query("SELECT 1 FROM team_projects WHERE name='Checkout'"))
      .rowCount,
  ).toBe(1);
});

test("remote HTTPS requires no network and invalid repository roots or credential-bearing URLs leave no project", async () => {
  for (const name of ["Invalid\u0000name", "A\nB", "  ", "x".repeat(121)])
    await expect(
      create({ name, requestKey: randomUUID() }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  const good = await create({
    name: "Remote",
    repository: "https://unreachable.invalid/example/source.git",
    requestKey: randomUUID(),
  });
  expect(good.repositorySourceId).toEqual(expect.any(String));
  expect(await call(owner, `projects/${good.id}/sources`)).toEqual([
    expect.objectContaining({ id: good.repositorySourceId, name: "source" }),
  ]);
  const root = join(temporary, "invalid-fixture-repo");
  execFileSync("/usr/bin/git", ["init", "--quiet", "--template=", root]);
  const nested = join(root, "subdir");
  await mkdir(nested);
  for (const repository of [
    temporary,
    join(temporary, "missing"),
    nested,
    root + "/.git",
    "http://example.invalid/x",
    "https://fixture@example.invalid/x",
    "https://example.invalid/x?key=fixture",
    "relative/repo",
  ]) {
    await expect(
      create({ name: "Invalid", repository, requestKey: randomUUID() }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  }
  expect(
    (await db.pool.query("SELECT 1 FROM team_projects WHERE name='Invalid'"))
      .rowCount,
  ).toBe(0);
});

test("a late database failure rolls back the project, membership and repository before retry", async () => {
  const requestKey = randomUUID(),
    input = {
      requestKey,
      name: "Rollback",
      repository: "https://example.invalid/rollback.git",
    };
  await db.pool.query(
    `ALTER TABLE personal_project_requests ADD CONSTRAINT test_late_failure CHECK(request_key <> '${requestKey}'::uuid)`,
  );
  await expect(create(input)).rejects.toThrow();
  expect(
    (await db.pool.query("SELECT 1 FROM team_projects WHERE name='Rollback'"))
      .rowCount,
  ).toBe(0);
  expect(
    (
      await db.pool.query(
        "SELECT 1 FROM data_sources WHERE config->>'location'=$1",
        [input.repository],
      )
    ).rowCount,
  ).toBe(0);
  await db.pool.query(
    "ALTER TABLE personal_project_requests DROP CONSTRAINT test_late_failure",
  );
  expect((await create(input)).repositorySourceId).toEqual(expect.any(String));
});
