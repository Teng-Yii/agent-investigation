import { afterEach, beforeEach, expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { openTeamDatabase } from "../../scripts/team-database.mjs";
import { TeamAuth } from "../../packages/investigation/src/team/auth.js";
import { startTeamWorkbench } from "../../packages/investigation/src/team/server.js";

let db: Awaited<ReturnType<typeof openTeamDatabase>>;
const apps: Awaited<ReturnType<typeof startTeamWorkbench>>[] = [];
beforeEach(async () => {
  db = await openTeamDatabase({ e2e: true });
});
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await db?.close();
});

async function start(localPersonal: boolean, personalOwner?: string) {
  const app = await startTeamWorkbench(db.pool, {
    port: 0,
    root: process.cwd(),
    localPersonal,
    personalOwner,
  });
  apps.push(app);
  return app.origin;
}
const post = (
  origin: string,
  path: string,
  data: object = {},
  extra: Record<string, string> = {},
) =>
  fetch(origin + "/api/team/" + path, {
    method: "POST",
    headers: { origin, "content-type": "application/json", ...extra },
    body: JSON.stringify(data),
  });
const me = (origin: string, cookie: string) =>
  fetch(origin + "/api/team/me", { headers: { cookie } });
const cookieOf = (response: Response) =>
  response.headers.get("set-cookie")!.split(";")[0];

test("parallel first visits get separate revocable sessions for one local owner, with CSRF and project scope", async () => {
  const o = await start(true);
  const responses = await Promise.all([
    post(o, "local-session"),
    post(o, "local-session"),
  ]);
  for (const r of responses) {
    expect(await r.json()).toEqual({ localPersonal: true });
    expect(r.headers.get("set-cookie")).toMatch(/HttpOnly; SameSite=Strict/);
  }
  const [first, second] = responses.map(cookieOf);
  expect(first === second).toBe(false);
  const who = await (await me(o, first)).json();
  expect(who.localPersonal).toBe(true);
  expect(who.user.id).toBe((await (await me(o, second)).json()).user.id);
  expect((await db.pool.query("SELECT 1 FROM team_users")).rowCount).toBe(1);
  expect(
    (await post(o, "local-session", {}, { cookie: first })).headers.has(
      "set-cookie",
    ),
  ).toBe(false);
  expect(
    (await post(o, "personal/workspace", {}, { cookie: first })).status,
  ).toBe(403);
  const headers = { cookie: first, "x-csrf-token": who.csrf };
  expect((await post(o, "personal/workspace", {}, headers)).ok).toBe(true);
  expect(
    (
      await fetch(o + "/api/team/projects/" + randomUUID() + "/members", {
        headers,
      })
    ).status,
  ).toBe(403);
  expect((await post(o, "logout", {}, headers)).ok).toBe(true);
  expect((await me(o, first)).status).toBe(401);
  expect((await me(o, second)).ok).toBe(true);
  await db.pool.query("UPDATE team_users SET disabled=true WHERE id=$1", [
    who.user.id,
  ]);
  expect((await me(o, second)).status).toBe(401);
  expect((await post(o, "local-session")).status).toBe(403);
  expect((await db.pool.query("SELECT 1 FROM team_users")).rowCount).toBe(1);
});

test("direct local origin is required and client input cannot select an identity", async () => {
  const o = await start(true);
  for (const headers of [
    { origin: "http://elsewhere.invalid" },
    { origin: "" },
    { forwarded: "for=127.0.0.1" },
    { "x-forwarded-for": "127.0.0.1" },
    { "sec-fetch-site": "same-site" },
  ])
    expect(
      (await post(o, "local-session", {}, headers as Record<string, string>))
        .status,
    ).toBe(403);
  expect((await post(o, "local-session", { username: "admin" })).status).toBe(
    400,
  );
  expect((await post(o, "login", { username: "admin" })).status).toBe(403);
  expect((await db.pool.query("SELECT 1 FROM team_users")).rowCount).toBe(0);
  await expect(
    startTeamWorkbench(db.pool, {
      port: 0,
      root: process.cwd(),
      localPersonal: true,
      publicOrigin: "https://team.invalid",
    }),
  ).rejects.toThrow(/公开/);
});

test("existing owner, ambiguous accounts and authenticated team sessions remain isolated", async () => {
  const password = "Synthetic-owner-session-test";
  const auth = new TeamAuth(db.pool);
  await auth.bootstrap("old-admin", "原工作区", password);
  const oldOwner = await db.pool.query(
    "SELECT id FROM team_users WHERE username='old-admin'",
  );
  const member = await auth.createUser(
    oldOwner.rows[0].id,
    "member",
    "成员",
    password,
  );
  const o = await start(true);
  const team = await start(false);
  expect(await (await post(team, "local-session")).json()).toEqual({
    localPersonal: false,
  });
  const teamCookie = cookieOf(
    await post(team, "login", { username: "member", password }),
  );
  const directCookie = cookieOf(
    await post(o, "local-session", {}, { cookie: teamCookie }),
  );
  const owner = await (await me(o, directCookie)).json();
  const wrongOwner = await post(o, "local-session", { expectedOwner: member });
  expect(wrongOwner.status).toBe(403);
  expect(wrongOwner.headers.has("set-cookie")).toBe(false);
  expect(owner.user.id).toBe(oldOwner.rows[0].id);
  expect((await (await me(team, teamCookie)).json()).user.id).toBe(member);
  expect(
    (await me(team, directCookie.replace(/^.*?=/, "team_session="))).status,
  ).toBe(401);
  expect(
    (await me(o, teamCookie.replace(/^.*?=/, directCookie.split("=")[0] + "=")))
      .status,
  ).toBe(401);
  await db.pool.query("UPDATE team_users SET is_admin=true WHERE id=$1", [
    member,
  ]);
  expect((await post(o, "local-session")).status).toBe(403);
  const configured = await start(true, "old-admin");
  const explicitly = cookieOf(await post(configured, "local-session"));
  expect((await (await me(configured, explicitly)).json()).user.id).toBe(
    owner.user.id,
  );
  const typo = await start(true, "absent");
  expect((await post(typo, "local-session")).status).toBe(403);
});

test("native folder choice requires a direct authenticated personal administrator and never opens from a capability check", async () => {
  let calls = 0,
    available = true;
  const repositoryDirectoryPicker = {
    available: async () => available,
    choose: async () => (++calls === 1 ? "/fixture/picked" : null),
  };
  const launch = async (localPersonal: boolean) => {
    const app = await startTeamWorkbench(db.pool, {
      localPersonal,
      port: 0,
      root: process.cwd(),
      repositoryDirectoryPicker,
    });
    apps.push(app);
    return app.origin;
  };
  const origin = await launch(true);
  const cookie = cookieOf(await post(origin, "local-session"));
  const identity = await (await me(origin, cookie)).json();
  expect(identity.canPickRepositoryDirectory).toBe(true);
  const headers = { cookie, "x-csrf-token": identity.csrf };
  const route = "personal/pick-repository-directory";
  expect((await post(origin, route, {}, { cookie })).status).toBe(403);
  expect(
    (
      await post(
        origin,
        route,
        {},
        { ...headers, origin: "https://other.invalid" },
      )
    ).status,
  ).toBe(403);
  expect(
    (await post(origin, route, {}, { ...headers, forwarded: "for=127.0.0.1" }))
      .status,
  ).toBe(403);
  expect((await post(origin, route, { path: "/test" }, headers)).status).toBe(
    400,
  );
  expect(calls).toBe(0);
  expect(await (await post(origin, route, {}, headers)).json()).toEqual({
    path: "/fixture/picked",
  });
  expect(await (await post(origin, route, {}, headers)).json()).toEqual({
    path: null,
  });
  available = false;
  expect(
    (await (await me(origin, cookie)).json()).canPickRepositoryDirectory,
  ).toBeUndefined();
  expect((await post(origin, route, {}, headers)).status).toBe(403);
  available = true;
  // Ordinary authenticated team-mode administrators cannot open a dialog on the server.
  const auth = new TeamAuth(db.pool);
  const password = "Synthetic-picker-team-fixture";
  const member = await auth.createUser(
    identity.user.id,
    "picker-user",
    "Fixture",
    password,
  );
  const team = await launch(false);
  const teamCookie = cookieOf(
    await post(team, "login", { username: "picker-user", password }),
  );
  await db.pool.query("UPDATE team_users SET is_admin=true WHERE id=$1", [
    member,
  ]);
  const other = await (await me(team, teamCookie)).json();
  expect(other.user.is_admin).toBe(true);
  expect(other.canPickRepositoryDirectory).toBeUndefined();
  expect(
    (
      await post(
        team,
        route,
        {},
        { cookie: teamCookie, "x-csrf-token": other.csrf },
      )
    ).status,
  ).toBe(403);
  await db.pool.query("UPDATE team_users SET is_admin=false WHERE id=$1", [
    identity.user.id,
  ]);
  expect((await post(origin, route, {}, headers)).status).toBe(403);
  expect(calls).toBe(2);
});
