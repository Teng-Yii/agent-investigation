import { test, expect } from "vitest";
import { reportOutputLimit } from "../../packages/investigation/src/runtime/report-output";
import { estimateMaximum } from "../../packages/investigation/src/budget/pricing";
const runtime: any = {
  mode: "real",
  prices: {
    currency: "CNY",
    unitScale: 6,
    models: {
      "fixture:flash": {
        maxInputTokens: 10000,
        maxOutputTokens: 10000,
        reservationOutputTokens: 10000,
        inputRate: "2000000",
        outputRate: "8000000",
        cacheReadRate: "40000",
        cacheWriteRate: "2000000",
        reasoningIncludedInOutput: true,
      },
    },
  },
};
test("bounded larger reports preserve the authoritative worst-case reservation", () => {
  expect(reportOutputLimit(runtime)).toBe(4096);
  const request: any = {
    selection: { provider: "fixture", model: "flash" },
    maxOutputTokens: 2048,
  };
  expect(estimateMaximum(request, runtime.prices)).toEqual(
    estimateMaximum({ ...request, maxOutputTokens: 4096 }, runtime.prices),
  );
  expect(reportOutputLimit({ ...runtime, mode: "demo" })).toBe(2048);
});
