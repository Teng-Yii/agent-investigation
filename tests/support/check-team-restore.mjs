import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, open } from "node:fs/promises";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { applyAllMigrations } from "../../scripts/migrations.mjs";
const root = process.cwd();
const require = createRequire(root + "/package.json");
const { Pool } = require("pg");
const { TeamAuth } = await import(
  root + "/packages/investigation/dist/team/auth.js"
);
const { TeamDirectory } = await import(
  root + "/packages/investigation/dist/team/access.js"
);
const { IncidentService } = await import(
  root + "/packages/investigation/dist/team/incidents.js"
);
const { TeamMaterials } = await import(
  root + "/packages/investigation/dist/team/materials.js"
);
const { TeamBudget } = await import(
  root + "/packages/investigation/dist/team/budget.js"
);
const schema = "team_restore_" + randomUUID().replaceAll("-", "");
const config = {
  host: "127.0.0.1",
  port: 55439,
  user: "postgres",
  database: "investigation_test",
};
const admin = new Pool(config);
let pool = new Pool({ ...config, options: `-c search_path=${schema},public` });
const dir = await mkdtemp("/tmp/team-restore-");
async function command(args, stdio) {
  await new Promise((resolve, reject) => {
    const child = spawn(
      "docker",
      ["exec", "-i", "agent-investigation-test-pg", ...args],
      { stdio },
    );
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0
        ? resolve()
        : reject(Error("Backup/restore subprocess failed; no payload printed")),
    );
  });
}
try {
  await admin.query(`CREATE SCHEMA ${schema}`);
  await applyAllMigrations(pool, root);
  const auth = new TeamAuth(pool),
    owner = await auth.bootstrap(
      "restoretest",
      "恢复演练",
      "Synthetic-restore-only-42",
    ),
    token = await auth.login("restoretest", "Synthetic-restore-only-42");
  const project = await new TeamDirectory(pool).createProject(
    owner,
    "恢复演练项目",
  );
  const id = await new IncidentService(pool).create(owner, project, {
    title: "合成故障",
    impact: "演练",
    service: "orders",
    environment: "test",
    version: "v1",
    severity: "P2",
    ownerId: owner,
    occurredAt: "2026-11-13T01:00:00Z",
  });
  const material = await new TeamMaterials(pool).upload(owner, id, {
    name: "test.log",
    content: "synthetic restore evidence",
    kind: "log",
    source: "演练",
    timeEnd: "2026-11-13T02:00:00Z",
  });
  await new TeamBudget(pool).createPeriod(owner, "restore", "1000000", 100);
  const before = (
    await pool.query("SELECT hash FROM materials WHERE id=$1", [material.id])
  ).rows[0].hash;
  await pool.end();
  const dump = await open(join(dir, "database.dump"), "wx", 0o600);
  await command(
    [
      "pg_dump",
      "-U",
      "postgres",
      "-d",
      "investigation_test",
      "--schema=" + schema,
      "--format=custom",
    ],
    ["ignore", dump.fd, "ignore"],
  );
  await dump.close();
  await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  const input = await open(join(dir, "database.dump"), "r");
  await command(
    [
      "pg_restore",
      "-U",
      "postgres",
      "-d",
      "investigation_test",
      "--exit-on-error",
      "--no-owner",
    ],
    [input.fd, "ignore", "ignore"],
  );
  await input.close();
  pool = new Pool({ ...config, options: `-c search_path=${schema},public` });
  const result = await new IncidentService(pool).get(owner, id);
  const after = (
    await pool.query("SELECT hash FROM materials WHERE id=$1", [material.id])
  ).rows[0].hash;
  const session = await new TeamAuth(pool).authenticate(token);
  const budgets = await new TeamBudget(pool).get(owner);
  if (
    result.title !== "合成故障" ||
    result.activities.length !== 2 ||
    before !== after ||
    session.id !== owner ||
    budgets[0].limit_units !== "1000000"
  )
    throw Error("Restored state mismatch");
  console.log(
    "PASS: PostgreSQL custom-format backup/restore preserved synthetic incident, audit, material hash, account/session and budget limit; no model calls.",
  );
} finally {
  await pool.end().catch(() => {});
  await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await admin.end();
  await rm(dir, { recursive: true, force: true });
}
