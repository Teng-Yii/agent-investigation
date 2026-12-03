import {
  ensureContextReady,
  installBillionAdapter,
} from "../../packages/investigation/dist/context/billion-adapter.js";
import { Pool } from "pg";
import { MeteredProvider } from "../../packages/investigation/dist/runtime/metered-provider.js";
import { BudgetLedger } from "../../packages/investigation/dist/budget/ledger.js";
import { installMetering } from "../../packages/investigation/dist/runtime/dsh-metering.js";
import {
  applyInvestigationToolPolicy,
  restrictInvestigationGlobals,
} from "../../packages/investigation/dist/runtime/tool-policy.js";
export const name = "context-pressure-fixture";
export const inject = ["llm", "agents", "tools", "systemPrompt", "compaction"];
export function apply(ctx: any) {
  const pool = new Pool({
    connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
  });
  const prices = {
    version: "context-fixture",
    environment: "test" as const,
    currency: "CNY",
    unitScale: 6,
    source: "synthetic fixture",
    capturedAt: "2026-11-11T00:00:00Z",
    models: {
      "deepseek-official:deepseek-v4-flash": {
        maxInputTokens: 1000000,
        maxOutputTokens: 2048,
        inputRate: "1000000",
        outputRate: "2000000",
        cacheReadRate: "500000",
        cacheWriteRate: "1000000",
        reasoningIncludedInOutput: true,
      },
    },
  };
  installMetering(
    ctx,
    new MeteredProvider(new BudgetLedger(pool), prices, async () => {
      throw new Error("stream only");
    }),
    async () => ({ investigationId: "context-fixture" }),
  );
  ctx.on("agent/created", async ({ agent }: any) => {
    await ensureContextReady(ctx, "billion");
    const scoped = agent.ctx;
    applyInvestigationToolPolicy(scoped);
    scoped.tools.register({
      name: "material_read",
      description: "Read one numbered synthetic fixture log.",
      parameters: {
        type: "object",
        properties: { index: { type: "integer", minimum: 0, maximum: 4 } },
        required: ["index"],
        additionalProperties: false,
      },
      output: {
        schema: { type: "string" },
        render: (_args: any, value: string) => [{ type: "text", text: value }],
      },
      async execute(args: any) {
        const index = args.index;
        return (
          `FIXTURE_DETAIL_${index}\n` +
          Array.from(
            {
              length:
                process.env.INVESTIGATION_LARGE_RESTORE === "1" ? 180 : 90,
            },
            (_, i) =>
              `line=${i} record=${index} deterministic observation payload ${String(i * 7919 + index).padStart(10, "0")}\n`,
          ).join("")
        );
      },
    });
    installBillionAdapter(scoped);
    restrictInvestigationGlobals(scoped);
    scoped.systemPrompt.section({
      name: "fixture-pinned-goal",
      order: 1000,
      interpolate: false,
      text: "PINNED_GOAL: investigate timeout; environment=test; version=v42; never modify systems.",
    });
  });
  ctx.effect(() => () => pool.end());
}
