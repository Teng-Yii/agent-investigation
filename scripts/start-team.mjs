import { StartupRecovery } from "../packages/investigation/dist/tasks/startup-recovery.js";
import { openTeamDatabase } from "./team-database.mjs";
import { startTeamWorkbench } from "../packages/investigation/dist/team/server.js";
import { TeamAuth } from "../packages/investigation/dist/team/auth.js";
const e2e = process.argv.includes("--e2e");
const db = await openTeamDatabase({ e2e });
let app;
try {
  if (e2e)
    await new TeamAuth(db.pool).bootstrap(
      "testadmin",
      "测试管理员",
      "Synthetic-team-test-42",
    );
  const port = e2e ? 4330 : Number(process.env.INVESTIGATION_PORT ?? 4330);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535)
    throw Error("Invalid team port");
  // The database ownership lock proves the prior runtime is stopped. Manual mode
  // cannot inspect model sessions; unresolved work pauses without any paid replay.
  await new StartupRecovery(db.pool, async () => ({
    state: "missing",
  })).recover();
  const labPort = process.env.INVESTIGATION_LAB_PORT
    ? Number(process.env.INVESTIGATION_LAB_PORT)
    : undefined;
  if (
    labPort !== undefined &&
    (!Number.isSafeInteger(labPort) || labPort < 1 || labPort > 65535)
  )
    throw Error("Invalid INVESTIGATION_LAB_PORT");
  app = await startTeamWorkbench(db.pool, {
    port,
    root: process.cwd(),
    labPort,
    ...(!e2e && process.env.TEAM_PUBLIC_ORIGIN
      ? { publicOrigin: process.env.TEAM_PUBLIC_ORIGIN }
      : {}),
  });
  console.log(
    `Team workbench: ${app.origin} (manual workflows; no model calls)`,
  );
} catch (e) {
  await db.close();
  throw e;
}
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  try {
    await app.close();
    await db.close();
    process.exit(0);
  } catch {
    process.exit(1);
  }
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
