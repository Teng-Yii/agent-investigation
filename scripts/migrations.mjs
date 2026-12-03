import { readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve } from "node:path";

/**
 * Migrations run in lexical filename order. Filenames are permanent keys in
 * schema_migrations, so never rename or edit an applied migration; see
 * packages/investigation/migrations/README.md.
 */
export const MIGRATIONS_DIR = "packages/investigation/migrations";

export async function readMigrations(root = process.cwd()) {
  const dir = resolve(root, MIGRATIONS_DIR);
  const names = (await readdir(dir)).filter((n) => n.endsWith(".sql")).sort();
  return Promise.all(
    names.map(async (name) => ({
      name,
      sql: await readFile(resolve(dir, name), "utf8"),
    })),
  );
}

/**
 * Apply each pending migration in its own transaction and record its hash.
 * `db` must be a single connection (pg Client or checked-out PoolClient).
 */
export async function applyTrackedMigrations(db, root = process.cwd()) {
  await db.query(
    "CREATE TABLE IF NOT EXISTS schema_migrations(name text PRIMARY KEY,hash text NOT NULL)",
  );
  for (const { name, sql } of await readMigrations(root)) {
    const hash = createHash("sha256").update(sql).digest("hex");
    const old = (
      await db.query("SELECT hash FROM schema_migrations WHERE name=$1", [name])
    ).rows[0];
    if (old) {
      if (old.hash !== hash) throw Error("Migration changed: " + name);
      continue;
    }
    await db.query("BEGIN");
    try {
      await db.query(sql);
      await db.query("INSERT INTO schema_migrations VALUES($1,$2)", [
        name,
        hash,
      ]);
      await db.query("COMMIT");
    } catch (e) {
      await db.query("ROLLBACK");
      throw e;
    }
  }
}

/** Test setup: every migration is idempotent, so apply all without tracking. */
export async function applyAllMigrations(db, root = process.cwd()) {
  for (const { sql } of await readMigrations(root)) await db.query(sql);
}
