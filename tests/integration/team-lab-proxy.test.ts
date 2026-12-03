import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { beforeAll, afterAll, test, expect } from "vitest";
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { TeamAuth } from "../../packages/investigation/src/team/auth";
import { startTeamWorkbench } from "../../packages/investigation/src/team/server";

const schema = "lab_" + randomUUID().replaceAll("-", "");
const url = "postgres://postgres@127.0.0.1:55439/investigation_test";
const admin = new Pool({ connectionString: url });
const pool = new Pool({
  connectionString: url,
  options: `-c search_path=${schema},public`,
});
const PASSWORD = "Synthetic-password-42";
const LAB_SESSION = "investigation_session=" + "a".repeat(64);

/** Stand-in for the lab process: records what the proxy forwarded. */
let lab: Server, labPort: number;
const seen: {
  method?: string;
  url?: string;
  headers: IncomingHttpHeaders;
  body: string;
}[] = [];

beforeAll(async () => {
  await admin.query(`CREATE SCHEMA ${schema}`);
  await applyAllMigrations(pool);
  const auth = new TeamAuth(pool);
  const root = await auth.bootstrap("labadmin", "实验室管理员", PASSWORD);
  await auth.createUser(root, "labmember", "普通成员", PASSWORD);
  lab = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
      });
      res.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": `${LAB_SESSION}; HttpOnly; SameSite=Strict; Path=/`,
      });
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((r) => lab.listen(0, "127.0.0.1", r));
  labPort = (lab.address() as { port: number }).port;
});
afterAll(async () => {
  await new Promise((r) => lab.close(r));
  await pool.end();
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  await admin.end();
});

async function login(origin: string, username: string) {
  const r = await fetch(origin + "/api/team/login", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ username, password: PASSWORD }),
  });
  expect(r.status).toBe(200);
  return r.headers.get("set-cookie")!.split(";")[0];
}

test("lab under the team address is admin-only and keeps sessions separate", async () => {
  const app = await startTeamWorkbench(pool, {
    port: 0,
    root: process.cwd(),
    labPort,
  });
  const o = app.origin;
  const noRedirect = { redirect: "manual" as const };
  try {
    const bare = await fetch(o + "/lab", noRedirect);
    expect(bare.status).toBe(302);
    expect(bare.headers.get("location")).toBe("/lab/");
    const signedOut = await fetch(o + "/lab/", noRedirect);
    expect(signedOut.status).toBe(302);
    expect(signedOut.headers.get("location")).toBe("/");
    expect((await fetch(o + "/lab/api/state")).status).toBe(401);

    const member = await login(o, "labmember");
    expect(
      (await fetch(o + "/lab/api/state", { headers: { cookie: member } }))
        .status,
    ).toBe(403);
    const memberMe = await (
      await fetch(o + "/api/team/me", { headers: { cookie: member } })
    ).json();
    expect(memberMe.labEnabled).toBe(false);

    const teamCookie = await login(o, "labadmin");
    const adminMe = await (
      await fetch(o + "/api/team/me", { headers: { cookie: teamCookie } })
    ).json();
    expect(adminMe.labEnabled).toBe(true);
    const cookie = `${teamCookie}; ${LAB_SESSION}`;
    const read = await fetch(o + "/lab/api/state?after=3", {
      headers: { cookie },
    });
    expect(read.status).toBe(200);
    expect(read.headers.get("set-cookie")).toContain("Path=/lab");
    const forwarded = seen.at(-1)!;
    expect(forwarded.url).toBe("/api/state?after=3");
    expect(forwarded.headers.host).toBe(`127.0.0.1:${labPort}`);
    expect(forwarded.headers.cookie).toBe(LAB_SESSION);
    expect(String(forwarded.headers.cookie)).not.toContain("team_session");

    expect(
      (
        await fetch(o + "/lab/api/investigations", {
          method: "POST",
          headers: { cookie, "content-type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(403);
    const write = await fetch(o + "/lab/api/investigations", {
      method: "POST",
      headers: {
        cookie,
        origin: o,
        "content-type": "application/json",
        "x-csrf-token": "lab-token",
      },
      body: '{"question":"x"}',
    });
    expect(write.status).toBe(200);
    const posted = seen.at(-1)!;
    expect(posted.method).toBe("POST");
    expect(posted.headers.origin).toBe(`http://127.0.0.1:${labPort}`);
    expect(posted.headers["x-csrf-token"]).toBe("lab-token");
    expect(posted.body).toBe('{"question":"x"}');
  } finally {
    await app.close();
  }
});

test("lab is absent without a configured port and reports when its process is down", async () => {
  const plain = await startTeamWorkbench(pool, {
    port: 0,
    root: process.cwd(),
  });
  try {
    expect((await fetch(plain.origin + "/lab/")).status).toBe(404);
  } finally {
    await plain.close();
  }
  const closed = createServer();
  await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
  const deadPort = (closed.address() as { port: number }).port;
  await new Promise((r) => closed.close(r));
  const app = await startTeamWorkbench(pool, {
    port: 0,
    root: process.cwd(),
    labPort: deadPort,
  });
  try {
    const cookie = await login(app.origin, "labadmin");
    const down = await fetch(app.origin + "/lab/api/state", {
      headers: { cookie },
    });
    expect(down.status).toBe(503);
  } finally {
    await app.close();
  }
});
