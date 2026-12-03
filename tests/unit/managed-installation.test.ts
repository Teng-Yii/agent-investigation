import { expect, test } from "vitest";
import { InstalledModels } from "../../packages/investigation/src/provider/installed.js";

const route = {
  id: "primary",
  label: "课堂",
  vendor: "custom",
  protocol: "anthropic-messages",
  model: "sample",
  baseUrl: "http://127.0.0.1:8900",
  credentialEnv: "TUTORIAL_API_KEY",
  currency: "USD",
  priceVersion: "school-v1",
  priceSource: "https://example.com/prices",
  priceCapturedAt: "2026-11-20T00:00:00Z",
  price: {
    maxInputTokens: 16000,
    maxOutputTokens: 4096,
    reasoningIncludedInOutput: true,
    inputRate: "10000",
    outputRate: "20000",
    cacheReadRate: "10000",
    cacheWriteRate: "10000",
  },
} as const;
const catalog = {
  version: 1 as const,
  defaultRoute: "primary",
  routes: [route],
  budgets: { USD: { totalUnits: "1500000", runUnits: "150000", maxCalls: 16 } },
};
test("keeps installer details out of the user catalog and pins the target across configuration changes", () => {
  const configured = new InstalledModels(catalog, {
    TUTORIAL_API_KEY: "test-fixture",
  });
  const binding = configured.pin();
  expect(binding.currency).toBe("USD");
  expect(configured.restore(binding).route.id).toBe("primary");
  expect(JSON.stringify(configured.publicView(false))).not.toMatch(
    /example\.com|TUTORIAL_API_KEY|test-fixture/,
  );
  expect(JSON.stringify(configured.publicView(true))).not.toContain(
    "test-fixture",
  );
  const changed = new InstalledModels(
    { ...catalog, routes: [{ ...route, model: "replaced" }] },
    { TUTORIAL_API_KEY: "test-fixture" },
  );
  expect(() => changed.restore(binding)).toThrow(/模型/);
  expect(() => new InstalledModels(catalog, {}).pin()).toThrow(/凭据/);
  expect(
    new InstalledModels(null, {}).publicView(false).modelCatalog.reason,
  ).toBeTruthy();
});
