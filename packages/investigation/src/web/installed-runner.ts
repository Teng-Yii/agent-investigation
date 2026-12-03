import type { Context } from "@deepseek-ai/cordis";
import type { Pool } from "pg";
import {
  InstalledModels,
  installationAccount,
  type RouteBinding,
} from "../provider/installed.js";
import { routeSelection } from "../provider/catalog.js";
import {
  managedPricing,
  managedRunCapacity,
} from "../budget/managed-pricing.js";
import { BudgetLedger } from "../budget/ledger.js";
import { installMetering } from "../runtime/dsh-metering.js";
import { MeteredProvider } from "../runtime/metered-provider.js";
import { resolveBudgetScope } from "../runtime/budget-scope.js";
import { teamDispatchAllowed } from "../team/dispatch.js";
import { MaterialStore } from "../materials/store.js";
import { sessionEventReader } from "../report/provenance.js";
import { runNative, type ActiveRuntime } from "./runner-factory.js";
import type { TeamRunner } from "../team/investigations.js";

export function installedRunner(
  ctx: Context,
  pool: Pool,
  installation: InstalledModels,
): TeamRunner {
  const active = new Map<string, ActiveRuntime>();
  const store = new MaterialStore(pool);
  const mode = installation
    .publicView(false)
    .modelCatalog.routes.some((r) => r.available)
    ? "real"
    : "manual";
  const meter = new MeteredProvider(
    new BudgetLedger(pool),
    async (request) => {
      const { rows } = await pool.query<{ model_binding: RouteBinding }>(
        "SELECT model_binding FROM workbench_settings WHERE investigation_id=$1",
        [request.scope.investigationId],
      );
      const { route } = installation.restore(rows[0]?.model_binding);
      const selected = routeSelection(route);
      if (
        request.scope.experimentId !== installationAccount(route.currency) ||
        selected.provider !== request.selection.provider ||
        selected.model !== request.selection.model
      )
        throw Error("请求与已绑定的模型或预算不匹配。");
      return managedPricing(route);
    },
    async () => {
      throw Error("Streaming provider required");
    },
    "real",
  );
  installMetering(ctx, meter, async (id) => {
    const scope = await resolveBudgetScope(pool, id);
    return scope && (await teamDispatchAllowed(pool, scope.investigationId))
      ? scope
      : undefined;
  });
  return {
    modelMode: mode,
    installation,
    readEvents: sessionEventReader(ctx),
    async run(input, strategy, binding) {
      const { route } = installation.restore(binding);
      const prices = await managedPricing(route);
      const { selection, outputLimit, maximumPerCall } = managedRunCapacity(
        route,
        prices,
      );
      return runNative(
        ctx,
        pool,
        store,
        [
          {
            id: route.id,
            selection,
            qualityTier: 1,
            qualified: true,
            qualification: "installed",
            maximumPerCall,
          },
        ],
        active,
        strategy,
        input,
        "installed",
        outputLimit,
      );
    },
    async cancel(id, runId) {
      await active.get(id)?.cancelInvestigation(id, runId);
    },
  };
}
