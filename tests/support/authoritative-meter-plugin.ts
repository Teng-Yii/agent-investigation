import { appendFileSync } from "node:fs";
import { MeteredProvider } from "../../packages/investigation/dist/runtime/metered-provider.js";
import { installMetering } from "../../packages/investigation/dist/runtime/dsh-metering.js";
export const name = "authoritative-meter-fixture";
export const inject = ["llm"];
export function apply(ctx: any) {
  const record = (status: string, value?: unknown) => {
    appendFileSync(
      process.env.INVESTIGATION_USAGE_TRACE!,
      JSON.stringify({ status, value }, (_, v) =>
        typeof v === "bigint" ? v.toString() : v,
      ) + "\n",
    );
  };
  const ledger: any = {
    reserve: async () => {
      record("reserved");
    },
    claimDispatch: async () => true,
    settle: async (_id: string, amount: unknown, usage: unknown) => {
      record("settled", { amount, usage });
    },
    markUnknown: async () => {
      record("unknown");
    },
  };
  installMetering(
    ctx,
    new MeteredProvider(
      ledger,
      {
        version: "fixture",
        environment: "test",
        currency: "CNY",
        unitScale: 6,
        source: "synthetic fixture",
        capturedAt: "2026-11-12",
        models: {
          "deepseek-official:deepseek-flash": {
            maxInputTokens: 1000000,
            maxOutputTokens: 2048,
            inputRate: "1000000",
            outputRate: "2000000",
            cacheReadRate: "1000000",
            cacheWriteRate: "1000000",
            reasoningIncludedInOutput: true,
          },
        },
      },
      async () => {
        throw Error("stream-only fixture");
      },
    ),
    async () => ({ investigationId: "fixture" }),
  );
}
