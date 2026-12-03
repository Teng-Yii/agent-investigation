import { RoutingService } from "../../packages/investigation/dist/routing/service.js";
import { RoutedRunner } from "../../packages/investigation/dist/routing/runner.js";
import { estimateMaximum } from "../../packages/investigation/dist/budget/pricing.js";
import { InputProcessor } from "../../packages/investigation/dist/events/input-processor.js";
import { CooperativeRunner } from "../../packages/investigation/dist/tasks/coordinator.js";
import { TaskBoard } from "../../packages/investigation/dist/tasks/board.js";
import { Pool } from "pg";
import { readFile, writeFile } from "node:fs/promises";
import { MaterialStore } from "../../packages/investigation/dist/materials/store.js";
import { InvestigationService } from "../../packages/investigation/dist/investigation/service.js";
import { DshInvestigationRunner } from "../../packages/investigation/dist/runtime/investigation-runner.js";
import { BudgetLedger } from "../../packages/investigation/dist/budget/ledger.js";
import { MeteredProvider } from "../../packages/investigation/dist/runtime/metered-provider.js";
import { resolveBudgetScope } from "../../packages/investigation/dist/runtime/budget-scope.js";
import { installMetering } from "../../packages/investigation/dist/runtime/dsh-metering.js";
export const name = "investigation-native-fixture";
export const inject = [
  "agents",
  "tools",
  "llm",
  "agentLoop",
  "sessionPersistence",
  "compaction",
  "systemPrompt",
];
export function apply(ctx: any) {
  const pool = new Pool({
    connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
  });
  const store = new MaterialStore(pool);
  const prices = {
    version: "fixture-native",
    environment: "test" as const,
    currency: "CNY",
    unitScale: 6,
    source: "fixture",
    capturedAt: "2026-11-11T00:00:00Z",
    models: {
      "investigation-fake:fixture": {
        maxInputTokens: 1000,
        maxOutputTokens: 2048,
        inputRate: "1000000",
        outputRate: "2000000",
        cacheReadRate: "500000",
        cacheWriteRate: "1000000",
        reasoningIncludedInOutput: true,
      },
    },
  };
  (prices.models as any)["investigation-fake:strong"] = {
    ...prices.models["investigation-fake:fixture"],
    inputRate: "3000000",
    outputRate: "6000000",
  };
  const caps = (
    process.env.INVESTIGATION_BAD_KEYED_JSON === "1" ||
    !!process.env.INVESTIGATION_WORKER_ERROR
      ? ["fixture"]
      : ["fixture", "strong"]
  ).map((model, index) => ({
    id: model,
    selection: { provider: "investigation-fake", model },
    qualityTier: index + 1,
    qualified: true,
    maximumPerCall: estimateMaximum(
      {
        attemptId: "quote",
        scope: { investigationId: "quote" },
        kind: "investigation",
        selection: { provider: "investigation-fake", model },
        messages: [],
        maxOutputTokens: 2048,
      },
      prices,
    ),
  }));
  const routing = new RoutingService(pool, caps);
  installMetering(
    ctx,
    new MeteredProvider(new BudgetLedger(pool), prices, async () => {
      throw new Error("stream only");
    }),
    (sessionId) => resolveBudgetScope(pool, sessionId),
  );
  void (async () => {
    try {
      const { id } = JSON.parse(
        await readFile(process.env.INVESTIGATION_FIXTURE_INPUT!, "utf8"),
      );
      const runtime = new DshInvestigationRunner(
        ctx,
        pool,
        store,
        { provider: "investigation-fake", model: "fixture" },
        undefined,
        process.env.INVESTIGATION_ROUTING === "1" ||
        process.env.INVESTIGATION_BAD_KEYED_JSON === "1" ||
        !!process.env.INVESTIGATION_WORKER_ERROR
          ? routing
          : undefined,
      );
      const cooperative = new CooperativeRunner(
        pool,
        new TaskBoard(pool),
        (input) => runtime.run(input),
        (id) => runtime.cancelTask(id),
      );
      const service = new InvestigationService(pool, store, async (input) => {
        if (process.env.INVESTIGATION_DISABLE_MEMORY === "1")
          input.memoryEnabled = false;
        if (process.env.INVESTIGATION_ROUTING === "1")
          return new RoutedRunner(pool, routing, runtime).run(input);
        if (process.env.INVESTIGATION_COOPERATIVE === "1")
          return cooperative.run(input);
        const first = await runtime.run(input);
        return process.env.INVESTIGATION_DOUBLE_RUN === "1"
          ? runtime.run(input)
          : first;
      });
      let inputTimer: ReturnType<typeof setInterval> | undefined;
      if (process.env.INVESTIGATION_CANCEL_TEST === "1") {
        const processor = new InputProcessor(pool, new TaskBoard(pool), (id) =>
          runtime.cancelInvestigation(id),
        );
        inputTimer = setInterval(() => {
          void processor.drain(id).catch(() => {});
        }, 20);
      }
      let result: any;
      try {
        if (process.env.INVESTIGATION_STARTUP_RECOVERY === "1") {
          const { StartupRecovery } = await import(
            "../../packages/investigation/dist/tasks/startup-recovery.js"
          );
          const { inspectSession } = await import(
            "../../packages/investigation/dist/runtime/session-recovery.js"
          );
          await new StartupRecovery(pool, (s) =>
            inspectSession(ctx, s),
          ).recover();
          result = await service.get(id);
        } else result = await service.run(id);
      } finally {
        if (inputTimer) clearInterval(inputTimer);
      }
      if (process.env.INVESTIGATION_RECOVER_TASK === "1") {
        const task = (
          await pool.query(
            "SELECT id FROM tasks WHERE investigation_id=$1 LIMIT 1",
            [id],
          )
        ).rows[0];
        await pool.query("DELETE FROM task_artifacts WHERE task_id=$1", [
          task.id,
        ]);
        await pool.query(
          "UPDATE tasks SET status='running',lease_expires=now()-interval '1 second' WHERE id=$1",
          [task.id],
        );
        await pool.query(
          "UPDATE investigations SET status='running',report=NULL WHERE id=$1",
          [id],
        );
        const { Reconciler } = await import(
          "../../packages/investigation/dist/tasks/reconcile.js"
        );
        const { readTaskRecovery } = await import(
          "../../packages/investigation/dist/tasks/dsh-recovery.js"
        );
        const recovered = await new Reconciler(
          pool,
          new TaskBoard(pool),
          (task) => readTaskRecovery(ctx, pool, store, task),
        ).reconcile(id);
        result = { ...(await service.run(id)), recovery: recovered };
      }
      if (process.env.INVESTIGATION_MEMORY_TEST === "1") {
        const { ObservationCollector } = await import(
          "../../packages/investigation/dist/memory/collector.js"
        );
        await new ObservationCollector(ctx, pool).drain();
        result = { ...result, ...(await service.get(id)) };
        result.memory = {
          observations: (
            await pool.query(
              "SELECT count(*)::int AS n FROM memory_observations WHERE investigation_id=$1",
              [id],
            )
          ).rows[0].n,
          states: (
            await pool.query(
              "SELECT status FROM memory_experiences WHERE investigation_id=$1",
              [id],
            )
          ).rows.map((r) => r.status),
          job: (
            await pool.query(
              "SELECT status FROM memory_jobs WHERE investigation_id=$1",
              [id],
            )
          ).rows[0]?.status,
        };
      }
      await writeFile(
        process.env.INVESTIGATION_FIXTURE_RESULT!,
        JSON.stringify(result),
      );
    } catch (error) {
      await writeFile(
        process.env.INVESTIGATION_FIXTURE_RESULT!,
        JSON.stringify({ error: String(error) }),
      );
    }
  })();
  ctx.effect(() => () => pool.end());
}
