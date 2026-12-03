import { sessionEventReader } from "../report/provenance.js";
import { teamDispatchAllowed } from "../team/dispatch.js";
import { startTeamWorkbench } from "../team/server.js";
import { createRunnerFactory, type ActiveRuntime } from "./runner-factory.js";
import { MaterialStore } from "../materials/store.js";
import { StartupRecovery } from "../tasks/startup-recovery.js";
import { inspectSession } from "../runtime/session-recovery.js";
import { runtimeFromEnvironment } from "../provider/deepseek.js";
import { demoRuntime } from "../runtime/demo-config.js";
import type { Context } from "@deepseek-ai/cordis";
import { Pool } from "pg";
import { writeFile } from "node:fs/promises";
import { requiredAbsolutePath as absolutePath } from "../config/environment.js";
import { startWorkbench } from "./api.js";
import { installMetering } from "../runtime/dsh-metering.js";
import { resolveBudgetScope } from "../runtime/budget-scope.js";
import { MeteredProvider } from "../runtime/metered-provider.js";
import { BudgetLedger } from "../budget/ledger.js";
import { InstalledModels } from "../provider/installed.js";
import { parseManagedCatalog } from "../provider/catalog.js";
import { installedRunner } from "./installed-runner.js";
export const name = "investigation-workbench";
export const inject = [
  "agents",
  "tools",
  "llm",
  "agentLoop",
  "sessionPersistence",
  "compaction",
  "systemPrompt",
];
export function apply(ctx: Context) {
  const installed = process.env.INVESTIGATION_INSTALLED_CATALOG;
  const runtime = runtimeFromEnvironment(
    installed === undefined ? process.env : {},
    demoRuntime,
  );
  const dbName = process.env.INVESTIGATION_DB_NAME;
  if (
    ![
      "investigation_demo",
      "investigation_e2e",
      "investigation_lab",
      "investigation_local",
      "investigation_real",
      "investigation_test",
    ].includes(dbName ?? "")
  )
    throw Error("Unapproved local demo database");
  const root = absolutePath("INVESTIGATION_ROOT");
  const isolation = {
    runtimeDir: absolutePath("INVESTIGATION_RUNTIME_DIR"),
    database: dbName!,
  };
  const readyFile = absolutePath("INVESTIGATION_READY_FILE");
  const port = Number(process.env.INVESTIGATION_PORT);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535)
    throw Error("Invalid loopback port");
  const dbPort = Number(process.env.INVESTIGATION_DB_PORT ?? 55439);
  if (!Number.isSafeInteger(dbPort) || dbPort < 1 || dbPort > 65535)
    throw Error("Unsupported database port");
  const pool = new Pool({
    host: "127.0.0.1",
    port: dbPort,
    user: process.env.PGUSER || "postgres",
    database: dbName,
  });
  if (installed === undefined)
    installMetering(
      ctx,
      new MeteredProvider(
        new BudgetLedger(pool),
        runtime.prices,
        async () => {
          throw Error("Streaming adapter only");
        },
        runtime.mode === "real" ? "real" : "test",
      ),
      async (sessionId) => {
        const scope = await resolveBudgetScope(pool, sessionId);
        if (
          process.env.INVESTIGATION_TEAM_MODE === "1" &&
          (!scope || !(await teamDispatchAllowed(pool, scope.investigationId)))
        )
          return undefined;
        return runtime.mode === "real" &&
          scope?.experimentId !== runtime.authorization?.accountId
          ? undefined
          : scope;
      },
    );
  let app: Awaited<ReturnType<typeof startWorkbench>> | undefined;
  const startLegacy = () =>
    startWorkbench(
      ctx,
      pool,
      runtime.capabilities,
      root,
      port,
      runtime,
      isolation,
    );
  const startTeam = async () => {
    if (installed !== undefined) {
      const catalog =
        installed === "null"
          ? null
          : parseManagedCatalog(JSON.parse(installed));
      const runner = installedRunner(
        ctx,
        pool,
        new InstalledModels(
          catalog,
          process.env,
          process.env.INVESTIGATION_INSTALL_PROBLEM,
          process.env.INVESTIGATION_INSTALL_LABEL,
        ),
      );
      await new StartupRecovery(
        pool,
        (s) => inspectSession(ctx, s),
        "zh-CN-v1",
      ).recover();
      return startTeamWorkbench(pool, {
        port,
        root,
        publicOrigin: process.env.TEAM_PUBLIC_ORIGIN,
        localPersonal: process.env.INVESTIGATION_LOCAL_PERSONAL === "1",
        personalOwner: process.env.INVESTIGATION_PERSONAL_OWNER,
        modelSetupPath: process.env.INVESTIGATION_FIRST_SETUP_PATH,
        modelMode: runner.modelMode,
        runner,
      });
    }
    await new StartupRecovery(
      pool,
      (s) => inspectSession(ctx, s),
      runtime.mode === "real" ? "zh-CN-v1" : "demo-legacy",
    ).recover();
    const active = new Map<string, ActiveRuntime>();
    const factory = createRunnerFactory(
      ctx,
      pool,
      new MaterialStore(pool),
      runtime.capabilities,
      root,
      runtime,
      active,
      isolation,
    );
    return startTeamWorkbench(pool, {
      port,
      root,
      labPort: labPortFromEnvironment(),
      localPersonal: process.env.INVESTIGATION_LOCAL_PERSONAL === "1",
      personalOwner: process.env.INVESTIGATION_PERSONAL_OWNER,
      publicOrigin: process.env.TEAM_PUBLIC_ORIGIN,
      modelMode: runtime.mode,
      runner: {
        modelMode: runtime.mode,
        readEvents: sessionEventReader(ctx),
        run: (input, strategy) => factory(strategy)(input),
        cancel: async (id, runId) => {
          await active.get(id)?.cancelInvestigation(id, runId);
        },
        parentAccountId:
          runtime.mode === "real"
            ? runtime.authorization!.accountId
            : undefined,
      },
    });
  };
  const starting = (
    process.env.INVESTIGATION_TEAM_MODE === "1" ? startTeam() : startLegacy()
  ).then(async (value) => {
    app = value;
    await writeFile(readyFile, "ready");
  });
  void starting.catch(() => {});
  ctx.effect(() => async () => {
    await starting.catch(() => {});
    await app?.close();
    await pool.end();
  });
}

/** Optional loopback port of the investigation lab proxied under /lab. */
export function labPortFromEnvironment(
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  const raw = env.INVESTIGATION_LAB_PORT;
  if (!raw) return undefined;
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535)
    throw Error("Invalid INVESTIGATION_LAB_PORT");
  return port;
}
