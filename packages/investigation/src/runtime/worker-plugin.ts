import { requiredAbsolutePath } from "../config/environment.js";
import { workerErrorPayload } from "../report/issues.js";
import { teamDispatchAllowed } from "../team/dispatch.js";
import { reportOutputLimit } from "./report-output.js";
import { runtimeFromEnvironment } from "../provider/deepseek.js";
import type { Context } from "@deepseek-ai/cordis";
import { Pool } from "pg";
import { readFile, writeFile, rename } from "node:fs/promises";
import { MaterialStore } from "../materials/store.js";
import { DshInvestigationRunner } from "./investigation-runner.js";
import { RoutingService } from "../routing/service.js";
import { RoutedRunner } from "../routing/runner.js";
import { installMetering } from "./dsh-metering.js";
import { MeteredProvider } from "./metered-provider.js";
import { BudgetLedger } from "../budget/ledger.js";
import { resolveBudgetScope } from "./budget-scope.js";
import { demoRuntime } from "./demo-config.js";
export const name = "isolated-investigation-worker";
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
  const provider = runtimeFromEnvironment(process.env, demoRuntime),
    caps = provider.capabilities;
  const database = process.env.INVESTIGATION_DB_NAME;
  if (
    ![
      "investigation_demo",
      "investigation_e2e",
      "investigation_lab",
      "investigation_test",
      "investigation_local",
      "investigation_real",
    ].includes(database ?? "")
  )
    throw Error("Unsupported worker database");
  const inputFile = requiredAbsolutePath("INVESTIGATION_WORKER_INPUT"),
    outputFile = requiredAbsolutePath("INVESTIGATION_WORKER_OUTPUT"),
    pendingFile = outputFile + ".tmp";
  const pool = new Pool({
    host: "127.0.0.1",
    port: Number(process.env.INVESTIGATION_DB_PORT ?? 55439),
    user: process.env.PGUSER || "postgres",
    database,
  });
  installMetering(
    ctx,
    new MeteredProvider(
      new BudgetLedger(pool),
      provider.prices,
      async () => {
        throw Error("Streaming only");
      },
      provider.mode === "real" ? "real" : "test",
    ),
    async (id) => {
      const scope = await resolveBudgetScope(pool, id);
      if (
        process.env.INVESTIGATION_TEAM_MODE === "1" &&
        (!scope || !(await teamDispatchAllowed(pool, scope.investigationId)))
      )
        return undefined;
      return provider.mode === "real" &&
        scope?.experimentId !== provider.authorization?.accountId
        ? undefined
        : scope;
    },
  );
  let runtime: DshInvestigationRunner | undefined;
  let activeId: string | undefined;
  const work = (async () => {
    const { input, strategy } = JSON.parse(await readFile(inputFile, "utf8"));
    activeId = input.id;
    const routing = new RoutingService(
      pool,
      caps,
      strategy,
      provider.mode === "real" ? "real" : "test",
    );
    runtime = new DshInvestigationRunner(
      ctx,
      pool,
      new MaterialStore(pool),
      caps[0].selection,
      {
        mode: input.contextMode,
        maxInputTokens: 16000,
        protectedEvidenceIds: [],
      },
      routing,
      reportOutputLimit(provider),
    );
    try {
      const report = await new RoutedRunner(pool, routing, runtime).run(input);

      await writeFile(pendingFile, JSON.stringify({ report }));
    } catch (error) {
      await writeFile(pendingFile, JSON.stringify(workerErrorPayload(error)));
    }
    await rename(pendingFile, outputFile);
  })();
  void work.catch(() => {});
  ctx.effect(() => async () => {
    if (activeId) await runtime?.cancelInvestigation(activeId);
    await work.catch(() => {});
    await pool.end();
  });
}
