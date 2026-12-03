import { Pool } from "pg";
import { BudgetLedger } from "../../packages/investigation/dist/budget/ledger.js";
import { MeteredProvider } from "../../packages/investigation/dist/runtime/metered-provider.js";
import { installMetering } from "../../packages/investigation/dist/runtime/dsh-metering.js";
export const name = "investigation-metering-fixture";
export const inject = ["llm"];
export function apply(ctx: any) {
  const pool = new Pool({
    connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
  });
  const prices = {
    version: "fixture-v1",
    environment: "test" as const,
    currency: "CNY",
    unitScale: 6,
    source: "synthetic fixture",
    capturedAt: "2026-11-11T00:00:00Z",
    models: {
      "investigation-fake:fixture": {
        maxInputTokens: 1000,
        maxOutputTokens: 100,
        inputRate: "1000000",
        outputRate: "2000000",
        cacheReadRate: "500000",
        cacheWriteRate: "1000000",
        reasoningIncludedInOutput: true,
      },
    },
  };
  const service = new MeteredProvider(
    new BudgetLedger(pool),
    prices,
    async () => {
      throw new Error("stream only");
    },
  );
  installMetering(ctx, service, async () => ({ investigationId: "meter" }));
  ctx.effect(() => () => pool.end());
}
