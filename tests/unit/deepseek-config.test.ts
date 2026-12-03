import { test, expect } from "vitest";
import {
  buildRealConfig,
  parseRealAuthorization,
  realProviderPatch,
  runtimeFromEnvironment,
} from "../../packages/investigation/src/provider/deepseek";
import {
  estimateMaximum,
  priceUsage,
} from "../../packages/investigation/src/budget/pricing";
import { priceSnapshotFixture } from "../support/deepseek-price-snapshot";
const models = {
  data: [
    {
      id: "deepseek-flash",
      context_window: 1048576,
      max_output_tokens: 393216,
      input_modalities: ["text", "image"],
      effort: { supported_levels: ["low", "high", "max"] },
    },
  ],
};
test("real launcher requires explicit positive budget and bounded calls before reading a key", () => {
  expect(() => parseRealAuthorization([])).toThrow();
  expect(() =>
    parseRealAuthorization([
      "--allow-paid",
      "--budget-cny",
      "10",
      "--max-calls",
      "4",
    ]),
  ).not.toThrow();
  expect(() =>
    parseRealAuthorization([
      "--allow-paid",
      "--budget-cny",
      "0",
      "--max-calls",
      "4",
    ]),
  ).toThrow();
});
test("authoritative ceilings and peak CNY rates bound the reservation, not requested output only", () => {
  const cfg = buildRealConfig(
    models,
    { totalUnits: "10000000", maxCalls: 4, model: "deepseek-flash" },
    priceSnapshotFixture(new Date("2026-11-12T04:00:00Z")),
    new Date("2026-11-12T04:00:00Z"),
  );
  const request = {
    attemptId: "fixture",
    scope: { investigationId: "fixture" },
    kind: "investigation" as const,
    selection: cfg.capabilities[0].selection,
    messages: [],
    maxOutputTokens: 2048,
  };
  expect(estimateMaximum(request, cfg.prices).units).toBe(5242880n);
  expect(
    priceUsage(request, cfg.prices, {
      inputTokens: 1000,
      cacheReadTokens: 1000,
      outputTokens: 100,
    }).units,
  ).toBe(2840n);
  expect(cfg.billingBasis).toBe("peak-price-upper-bound");
});
test("missing metadata and stale price snapshots fail closed", () => {
  expect(() =>
    buildRealConfig(
      { data: [] },
      { totalUnits: "10000000", maxCalls: 4, model: "deepseek-flash" },
      priceSnapshotFixture(new Date("2026-11-12T04:00:00Z")),
      new Date("2026-11-12T04:00:00Z"),
    ),
  ).toThrow();
  expect(() =>
    buildRealConfig(
      models,
      { totalUnits: "10000000", maxCalls: 4, model: "deepseek-flash" },
      priceSnapshotFixture(new Date("2026-11-12T04:00:00Z")),
      new Date("2027-01-01T00:00:00Z"),
    ),
  ).toThrow("price");
});
test("provider profile contains credential reference only and disables retries", () => {
  const text = realProviderPatch();
  expect(text).toContain("DEEPSEEK_API_KEY");
  expect(text).toContain("maxRetries: 0");
  expect(text).toContain("https://api.deepseek.com/anthropic");
  expect(text).not.toContain("local-demo-provider");
});
test("startup refuses unauthorized launch before loading any local credential file", async () => {
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join, resolve } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const dir = await mkdtemp(join(tmpdir(), "real-launch-denied-"));
  try {
    await writeFile(
      join(dir, ".env"),
      "DEEPSEEK_API_KEY=fixture-never-disclose",
    );
    const r = spawnSync(
      process.execPath,
      [resolve("scripts/start-demo.mjs"), "--real"],
      { cwd: dir, env: { PATH: process.env.PATH }, encoding: "utf8" },
    );
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("Explicit");
    expect(r.stderr + r.stdout).not.toContain("fixture-never-disclose");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test("controlled context experiment cannot reduce monetary reservations", () => {
  const authorization = parseRealAuthorization([
    "--allow-paid",
    "--budget-cny",
    "10",
    "--max-calls",
    "12",
    "--context-test-window",
    "32000",
    "--context-test-threshold",
    "25",
  ]);
  const config = buildRealConfig(
    models,
    authorization,
    priceSnapshotFixture(new Date("2026-11-12T05:13:31Z")),
    new Date("2026-11-12T05:13:31Z"),
  );
  expect(config.contextExperiment).toEqual({
    windowTokens: 32000,
    thresholdPercent: 25,
  });
  expect(config.capabilities[0].maximumPerCall.units).toBe(5242880n);
  expect(() =>
    parseRealAuthorization([
      "--allow-paid",
      "--budget-cny",
      "10",
      "--max-calls",
      "12",
      "--context-test-window",
      "32000",
    ]),
  ).toThrow();
});

test("reviewed local snapshot updates reservation without editing provider code", () => {
  const now = new Date("2028-01-01T00:00:00Z");
  const snapshot = priceSnapshotFixture(now);
  snapshot.models["deepseek-flash"].peakCNYRates.input = "3";
  const config = buildRealConfig(
    models,
    { totalUnits: "10000000", maxCalls: 4, model: "deepseek-flash" },
    snapshot,
    now,
  );
  expect(config.capabilities[0].maximumPerCall.units).toBe(6291456n);
  expect(config.prices.capturedAt).toBe(snapshot.capturedAt);
  expect(config.priceExpiresAt).toBe(snapshot.expiresAt);
  expect(() =>
    buildRealConfig(
      models,
      { totalUnits: "6000000", maxCalls: 4, model: "deepseek-flash" },
      snapshot,
      now,
    ),
  ).toThrow("budget");
});
test.each([
  [
    "unreviewed",
    (s: any) => {
      delete s.review;
    },
  ],
  [
    "wrong currency",
    (s: any) => {
      s.currency = "USD";
    },
  ],
  [
    "unofficial source",
    (s: any) => {
      s.source =
        "https://api-docs.deepseek.com.evil.test/zh-cn/quick_start/pricing/";
    },
  ],
  [
    "invalid expiry",
    (s: any) => {
      s.expiresAt = "not-a-date";
    },
  ],
  [
    "long expiry",
    (s: any) => {
      s.expiresAt = "2028-01-03T00:00:00Z";
    },
  ],
  [
    "future capture",
    (s: any) => {
      s.capturedAt = "2028-01-01T01:00:00Z";
    },
  ],
  [
    "negative rate",
    (s: any) => {
      s.models["deepseek-flash"].peakCNYRates.input = "-2";
    },
  ],
  [
    "zero rate",
    (s: any) => {
      s.models["deepseek-flash"].peakCNYRates.output = "0";
    },
  ],
  [
    "non-finite rate",
    (s: any) => {
      s.models["deepseek-flash"].peakCNYRates.output = "Infinity";
    },
  ],
  [
    "changed capacity",
    (s: any) => {
      s.models["deepseek-flash"].contextWindow = 524288;
    },
  ],
])("invalid price snapshot refuses paid configuration: %s", (_name, mutate) => {
  const now = new Date("2028-01-01T00:00:00Z"),
    snapshot = priceSnapshotFixture(now);
  mutate(snapshot);
  expect(() =>
    buildRealConfig(
      models,
      { totalUnits: "10000000", maxCalls: 4, model: "deepseek-flash" },
      snapshot,
      now,
    ),
  ).toThrow();
});
test("price snapshot expires at exact boundary and runtime rejects invalid serialized expiry", () => {
  const now = new Date(),
    snapshot = priceSnapshotFixture(now);
  const config = buildRealConfig(
    models,
    { totalUnits: "10000000", maxCalls: 4, model: "deepseek-flash" },
    snapshot,
    now,
  );
  expect(() =>
    buildRealConfig(
      models,
      { totalUnits: "10000000", maxCalls: 4, model: "deepseek-flash" },
      snapshot,
      new Date(snapshot.expiresAt),
    ),
  ).toThrow("expired");
  config.authorization = {
    totalUnits: "10000000",
    maxCalls: 4,
    model: "deepseek-flash",
    accountId: "fixture",
    expiresAt: new Date(now.getTime() + 60000).toISOString(),
  };
  const environment = () => ({
    INVESTIGATION_PROVIDER_MODE: "real",
    INVESTIGATION_PROVIDER_CONFIG: JSON.stringify(config, (_, v) =>
      typeof v === "bigint" ? v.toString() : v,
    ),
  });
  expect(runtimeFromEnvironment(environment(), config).mode).toBe("real");
  config.priceExpiresAt = "not-a-date";
  expect(() => runtimeFromEnvironment(environment(), config)).toThrow();
});

test("runtime refuses prices and reservation ceilings that differ from reviewed snapshot", () => {
  const now = new Date();
  const original = buildRealConfig(
    models,
    { totalUnits: "10000000", maxCalls: 4, model: "deepseek-flash" },
    priceSnapshotFixture(now),
    now,
  );
  original.authorization = {
    totalUnits: "10000000",
    maxCalls: 4,
    model: "deepseek-flash",
    accountId: "fixture",
    expiresAt: new Date(now.getTime() + 60000).toISOString(),
  };
  for (const mutate of [
    (c: any) => {
      c.prices.models["deepseek-official:deepseek-flash"].inputRate = "1";
    },
    (c: any) => {
      c.prices.models[
        "deepseek-official:deepseek-flash"
      ].reservationOutputTokens = 2048;
    },
    (c: any) => {
      c.capabilities[0].maximumPerCall.units = "1";
    },
    (c: any) => {
      c.authorization.expiresAt = new Date(
        Date.parse(c.priceExpiresAt) + 1,
      ).toISOString();
    },
  ]) {
    const config = JSON.parse(
      JSON.stringify(original, (_, v) =>
        typeof v === "bigint" ? v.toString() : v,
      ),
    );
    mutate(config);
    expect(() =>
      runtimeFromEnvironment(
        {
          INVESTIGATION_PROVIDER_MODE: "real",
          INVESTIGATION_PROVIDER_CONFIG: JSON.stringify(config),
        },
        original,
      ),
    ).toThrow();
  }
});

test("team pilot explicitly permits 36 total requests without changing standalone ceiling", () => {
  const args = ["--allow-paid", "--budget-cny", "12", "--max-calls", "36"];
  expect(parseRealAuthorization(["--team", ...args]).maxCalls).toBe(36);
  expect(() => parseRealAuthorization(args)).toThrow();
  expect(() =>
    parseRealAuthorization([
      "--team",
      "--allow-paid",
      "--budget-cny",
      "12",
      "--max-calls",
      "37",
    ]),
  ).toThrow();
});
