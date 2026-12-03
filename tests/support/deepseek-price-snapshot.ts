// Synthetic price fixture; never an attestation of current official pricing.
export function priceSnapshotFixture(now = new Date()) {
  return {
    version: "fixture-cny-peak",
    source: "https://api-docs.deepseek.com/zh-cn/quick_start/pricing/",
    currency: "CNY",
    capturedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 3600000).toISOString(),
    review: { method: "explicit-cli", confirmedAt: now.toISOString() },
    models: {
      "deepseek-flash": {
        contextWindow: 1048576,
        maxOutputTokens: 393216,
        peakCNYRates: { input: "2", cacheRead: "0.04", output: "8" },
      },
      "deepseek-v4-pro": {
        contextWindow: 1048576,
        maxOutputTokens: 393216,
        peakCNYRates: { input: "9", cacheRead: "0.30", output: "27" },
      },
    },
  };
}
