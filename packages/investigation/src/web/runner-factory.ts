import { reportOutputLimit } from "../runtime/report-output.js";
import { IsolatedWorker } from "../runtime/isolated-worker.js";
import { DshInvestigationRunner } from "../runtime/investigation-runner.js";
import { RoutingService } from "../routing/service.js";
import { RoutedRunner } from "../routing/runner.js";
import type { Context } from "@deepseek-ai/cordis";
import type { Pool } from "pg";
import type { MaterialStore } from "../materials/store.js";
import type { ProviderRuntime } from "../provider/deepseek.js";
import type { ModelCapability } from "../routing/model-capabilities.js";
import type { Strategy } from "../routing/policy.js";
import type { InvestigationInput } from "../investigation/types.js";

export interface ActiveRuntime {
  cancelInvestigation(id: string, runId?: string): Promise<void>;
}
type WorkbenchInput = InvestigationInput & {
  demoScenario?: "normal" | "slow" | "unknown";
};

/** Where billion-context workers keep their isolated runtime state. */
export interface IsolationTarget {
  runtimeDir: string;
  database: string;
}

export function createRunnerFactory(
  ctx: Context,
  pool: Pool,
  store: MaterialStore,
  capabilities: ModelCapability[],
  root: string,
  runtime: ProviderRuntime,
  runtimes: Map<string, ActiveRuntime>,
  isolation: IsolationTarget,
) {
  return (strategy: Strategy) => async (input: WorkbenchInput) => {
    if (input.contextMode === "billion") {
      const worker = new IsolatedWorker(
        root,
        isolation.runtimeDir,
        isolation.database,
        runtime,
      );
      runtimes.set(input.id, worker);
      try {
        return await worker.run(input, strategy);
      } finally {
        if (runtimes.get(input.id) === worker) runtimes.delete(input.id);
      }
    }
    return runNative(
      ctx,
      pool,
      store,
      capabilities,
      runtimes,
      strategy,
      input,
      runtime.mode === "real" ? "real" : "test",
      reportOutputLimit(runtime),
    );
  };
}

export async function runNative(
  ctx: Context,
  pool: Pool,
  store: MaterialStore,
  capabilities: ModelCapability[],
  runtimes: Map<string, ActiveRuntime>,
  strategy: Strategy,
  input: InvestigationInput,
  mode: "test" | "real" | "installed",
  outputLimit: number,
) {
  const routing = new RoutingService(pool, capabilities, strategy, mode);
  const native = new DshInvestigationRunner(
    ctx,
    pool,
    store,
    capabilities[0].selection,
    undefined,
    routing,
    outputLimit,
  );
  runtimes.set(input.id, native);
  try {
    return await new RoutedRunner(pool, routing, native).run(input);
  } finally {
    if (runtimes.get(input.id) === native) runtimes.delete(input.id);
  }
}
