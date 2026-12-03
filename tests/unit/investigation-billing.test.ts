import { expect, test } from "vitest";
import { deepseekWindow } from "../../packages/investigation/src/budget/time-window";
import { summarizeBilling } from "../../packages/investigation/src/budget/report";
import { parseDeepseekPage } from "../../packages/investigation/src/budget/managed-pricing";

const at = (time: string) => Date.parse(time + "+08:00");
test("DeepSeek uses Beijing weekday periods, gazetted holidays, and a conservative interval at a crossing", () => {
  const slot = (a: string, b = a) => deepseekWindow(at(a), at(b));
  expect(slot("2026-11-20T09:00:00")).toBe("peak");
  expect(slot("2026-11-20T12:00:00")).toBe("off-peak");
  expect(slot("2026-10-01T10:00:00")).toBe("off-peak");
  expect(slot("2026-10-10T11:00:00")).toBe("off-peak");
  expect(slot("2026-11-20T08:59:59", "2026-11-20T09:00:00")).toBe(
    "upper-bound",
  );
  expect(slot("2030-01-11T10:30:00")).toBe("upper-bound");
});
test("published DeepSeek pricing requires the model, rate labels and schedule to agree", () => {
  const cells = (...values: string[]) =>
    "<tr>" + values.map((v) => "<td>" + v + "</td>").join("") + "</tr>";
  const html =
    "<table>" +
    cells("模型", "deepseek-flash(1)", "deepseek-v4-pro") +
    cells(
      "价格(2)",
      "百万tokens输入（缓存命中）",
      "空闲时段",
      "0.02元",
      "0.15元",
    ) +
    cells("高峰时段", "0.04元", "0.30元") +
    cells("百万tokens输入（缓存未命中）", "空闲时段", "1元", "4.5元") +
    cells("高峰时段", "2元", "9.0元") +
    cells("百万tokens输出", "空闲时段", "4元", "13.5元") +
    cells("高峰时段", "8元", "27.0元") +
    "</table>北京时间周一至周五（不含中国法定节假日）9:00 - 12:00、14:00 - 18:00 为高峰时段";
  expect(parseDeepseekPage(html, "deepseek-flash").peak.outputRate).toBe(
    "8000000",
  );
  expect(parseDeepseekPage(html, "deepseek-v4-pro").offPeak.cacheReadRate).toBe(
    "150000",
  );
  expect(() =>
    parseDeepseekPage(html.replace("9:00", "8:00"), "deepseek-flash"),
  ).toThrow();
  expect(() =>
    parseDeepseekPage(html.replace("缓存命中", "未知分类"), "deepseek-flash"),
  ).toThrow();
  expect(() => parseDeepseekPage(html, "unknown")).toThrow();
});
test("historical, incomplete and current charges remain separate in native currency", () => {
  const row = {
    id: "one",
    revision: 1,
    kind: "investigation",
    status: "settled",
    actual_units: "8",
    maximum_units: "45",
    at: "2026-11-20T00:00:00Z",
    dispatched: true,
    quote: { billingBasis: "peak-price-upper-bound" },
    usage: { inputTokens: 2, outputTokens: 1 },
  };
  const result = summarizeBilling("USD", 2, [
    row,
    {
      ...row,
      id: "new",
      revision: 2,
      status: "unknown",
      actual_units: null,
      usage: null,
    },
    {
      ...row,
      id: "unbound",
      revision: null,
      status: "reserved",
      actual_units: null,
      dispatched: false,
      usage: null,
    },
  ]);
  expect(result.total).toMatchObject({
    settled: "8",
    upperBound: "8",
    reserved: "45",
    unknown: "45",
    calls: 2,
    upperBoundCalls: 1,
    missingUsageCalls: 1,
  });
  expect(result.current).toMatchObject({
    settled: "0",
    reserved: "0",
    unknown: "45",
    calls: 1,
  });
  expect(result.attempts[0].basis).toBe("upper-bound");
  expect(result.currency).toBe("USD");
});

import { createHash } from "node:crypto";
import { createManagedPricing } from "../../packages/investigation/src/budget/managed-pricing";
import type { ManagedRoute } from "../../packages/investigation/src/provider/catalog";

const modelPrice = {
  maxInputTokens: 1024,
  maxOutputTokens: 256,
  inputRate: "2000000",
  cacheReadRate: "40000",
  cacheWriteRate: "2000000",
  outputRate: "8000000",
  reasoningIncludedInOutput: true,
};
const publicPrice = "https://developers.openai.com/api/docs/pricing";
const baseRoute: ManagedRoute = {
  id: "test",
  label: "练习",
  vendor: "openai",
  model: "fixture",
  protocol: "openai-responses",
  baseUrl: "https://api.openai.com/v1",
  credentialEnv: "TEST_API_KEY",
  currency: "USD",
  price: modelPrice,
  priceCapturedAt: "2026-11-01T00:00:00Z",
  priceVersion: "fixture",
  priceSource: publicPrice,
};

test("a reviewed official page is revalidated after 24 hours; changed prices block before dispatch", async () => {
  let body = "current official tariff",
    reads = 0;
  const source = createManagedPricing(async () => {
    reads++;
    return new Response(body);
  });
  const route = {
    ...baseRoute,
    priceCheck: {
      url: publicPrice,
      sha256: createHash("sha256").update(body).digest("hex"),
    },
  };
  const now = Date.parse("2026-11-20T00:00:00Z");
  const [a, b] = await Promise.all([source(route, now), source(route, now)]);
  expect(a.currency).toBe("USD");
  expect(a).toEqual(b);
  expect(reads).toBe(1);
  body = "changed rates";
  await expect(source(route, now + 86400000)).rejects.toThrow(/已更新/);
  expect(reads).toBe(2);
  await expect(
    source(
      {
        ...route,
        priceCheck: { ...route.priceCheck, url: "https://example.test/no" },
      },
      now,
    ),
  ).rejects.toThrow(/核验地址/);
});
test("stale official snapshots block while an explicit custom provider price retains its own currency and expiry", async () => {
  const source = createManagedPricing(async () => {
    throw Error("unexpected access");
  });
  const now = Date.parse("2026-11-20T00:00:00Z");
  await expect(source(baseRoute, now)).rejects.toThrow(/已过期/);
  const current = await source(
    { ...baseRoute, vendor: "custom", currency: "CNY" },
    now,
  );
  expect(current.currency).toBe("CNY");
  expect(current.billingBasis).toBe("installer-fixed");
  await expect(
    source(
      {
        ...baseRoute,
        vendor: "custom",
        priceExpiresAt: "2026-11-19T09:00:00Z",
      },
      now,
    ),
  ).rejects.toThrow(/已到期/);
});

import {
  estimateMaximum,
  priceUsage,
} from "../../packages/investigation/src/budget/pricing";
const ratedRequest = {
  attemptId: "tier-check",
  scope: { investigationId: "fixture" },
  kind: "investigation" as const,
  selection: { provider: "test", model: "model" },
  maxOutputTokens: 20,
  messages: [],
};
const band = (through: number, outputRate: string) => ({
  through,
  inputRate: "1000000",
  cacheReadRate: "500000",
  cacheWriteRate: "2000000",
  cacheWrite1hRate: "3000000",
  outputRate,
});
const bands = {
  version: "bands",
  environment: "test" as const,
  currency: "USD",
  source: "fixture",
  capturedAt: "2026-11-20T00:00:00Z",
  unitScale: 6,
  models: {
    "test:model": {
      ...modelPrice,
      maxInputTokens: 200,
      maxOutputTokens: 100,
      inputTiers: [band(100, "3000000"), band(200, "6000000")],
    },
  },
};
test("tier uses all input categories once and charges long TTL token writes at their own rate", () => {
  expect(
    priceUsage(ratedRequest, bands, {
      inputTokens: 40,
      cacheReadTokens: 50,
      cacheWriteTokens: 10,
      cacheWrite1hTokens: 3,
      outputTokens: 5,
    }).units,
  ).toBe(103n);
  expect(
    priceUsage(ratedRequest, bands, {
      inputTokens: 41,
      cacheReadTokens: 50,
      cacheWriteTokens: 10,
      cacheWrite1hTokens: 3,
      outputTokens: 5,
    }).units,
  ).toBe(119n);
  expect(estimateMaximum(ratedRequest, bands).units).toBe(720n);
  expect(() =>
    priceUsage(ratedRequest, bands, {
      inputTokens: 189,
      cacheReadTokens: 20,
      outputTokens: 1,
    }),
  ).toThrow(/tier|分档/);
  expect(() =>
    priceUsage(ratedRequest, bands, {
      inputTokens: 1,
      cacheWriteTokens: 3,
      outputTokens: 1,
    }),
  ).toThrow(/TTL/);
  expect(() =>
    priceUsage(ratedRequest, bands, {
      inputTokens: 1,
      cacheWriteTokens: 3,
      cacheWrite1hTokens: 4,
      outputTokens: 1,
    }),
  ).toThrow(/TTL/);
});

import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("the installer review binds the selected official page and preserves other configuration", async () => {
  const { reviewModelPriceFile } = await import(
    "../../scripts/review-model-price.mjs"
  );
  const directory = await mkdtemp(join(tmpdir(), "pricing-review-"));
  try {
    const file = join(directory, "models.json");
    const original = JSON.parse(
      await readFile("examples/models/installer.json", "utf8"),
    );
    original.routes.find((r: { id: string }) => r.id === "gpt").priceVersion =
      "reviewed-for-test";
    await writeFile(file, JSON.stringify(original));
    let calls = 0;
    const fake = async () => {
      calls++;
      return new Response("reviewed tariff publication");
    };
    await expect(reviewModelPriceFile(file, "gateway", fake)).rejects.toThrow(
      /自定义/,
    );
    const entry = await reviewModelPriceFile(file, "gpt", fake);
    expect(calls).toBe(1);
    const after = JSON.parse(await readFile(file, "utf8"));
    expect(after.routes.filter((r: { id: string }) => r.id !== "gpt")).toEqual(
      original.routes.filter((r: { id: string }) => r.id !== "gpt"),
    );
    const route = after.routes.find((r: { id: string }) => r.id === "gpt");
    expect(route.priceCheck.sha256).toBe(
      createHash("sha256").update("reviewed tariff publication").digest("hex"),
    );
    expect(route.credentialEnv).toBe(
      original.routes.find((r: { id: string }) => r.id === "gpt").credentialEnv,
    );
    expect(entry.route).toBe("gpt");
    expect(after.budgets).toEqual(original.budgets);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
