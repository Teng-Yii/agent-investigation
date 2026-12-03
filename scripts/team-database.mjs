import { Pool } from "pg";
import { applyTrackedMigrations } from "./migrations.mjs";
import { randomUUID } from "node:crypto";
export async function openTeamDatabase({ e2e = false } = {}) {
  const schema = e2e
    ? "team_e2e_" + randomUUID().replaceAll("-", "")
    : undefined;
  const config = e2e
    ? {
        host: "127.0.0.1",
        port: 55439,
        user: "postgres",
        database: "investigation_test",
      }
    : {
        host: "127.0.0.1",
        port: Number(process.env.INVESTIGATION_DB_PORT ?? 55440),
        user: process.env.PGUSER ?? "postgres",
        database: process.env.INVESTIGATION_DB_NAME ?? "investigation_local",
        password: process.env.PGPASSWORD,
      };
  if (
    ![
      "investigation_local",
      "investigation_real",
      "investigation_test",
    ].includes(config.database)
  )
    throw Error("Unsupported team database");
  const admin = new Pool(config);
  if (schema) await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({
    ...config,
    ...(schema ? { options: `-c search_path=${schema},public` } : {}),
  });
  const owner = await pool.connect();
  try {
    if (
      !(
        await owner.query(
          "SELECT pg_try_advisory_lock(hashtext($1)) AS locked",
          [schema ?? "investigation-workbench-owner"],
        )
      ).rows[0].locked
    )
      throw Error("Database is owned by another running workbench");
    await applyTrackedMigrations(owner);
  } catch (e) {
    owner.release();
    await pool.end();
    if (schema) await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
    throw e;
  }
  return {
    pool,
    async close() {
      owner.release();
      await pool.end();
      if (schema) await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    },
  };
}
