import { estimateMaximum, type PriceManifest } from "../budget/pricing.js";
export const prices: PriceManifest = {
  version: "local-fixture-v1",
  environment: "test",
  currency: "CNY",
  unitScale: 6,
  source: "local synthetic prices, not DeepSeek pricing",
  capturedAt: "2026-11-11T00:00:00Z",
  models: Object.fromEntries(
    ["small", "strong"].map((model, i) => [
      "local-demo:" + model,
      {
        maxInputTokens: 32000,
        maxOutputTokens: 2048,
        inputRate: String((i + 1) * 1000000),
        outputRate: String((i + 1) * 2000000),
        cacheReadRate: String((i + 1) * 1000000),
        cacheWriteRate: String((i + 1) * 1000000),
        reasoningIncludedInOutput: true,
      },
    ]),
  ),
};
export const caps = ["small", "strong"].map((model, i) => ({
  id: model,
  selection: { provider: "local-demo", model },
  qualityTier: i + 1,
  qualified: true,
  qualification: "fixture" as const,
  maximumPerCall: estimateMaximum(
    {
      attemptId: "estimate",
      scope: { investigationId: "estimate" },
      kind: "investigation",
      selection: { provider: "local-demo", model },
      messages: [],
      maxOutputTokens: 2048,
    },
    prices,
  ),
}));

export const demoRuntime = {
  mode: "demo" as const,
  prices,
  capabilities: caps,
  billingBasis: "synthetic" as const,
  defaultRunUnits: "100000",
};
