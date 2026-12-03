import { randomUUID } from "node:crypto";
import { beforeAll, afterAll, expect, test, vi } from "vitest";
import { Pool } from "pg";
import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { BudgetLedger } from "../../packages/investigation/src/budget/ledger";
import { remainingCalls } from "../../packages/investigation/src/budget/call-capacity";
import { billingForInvestigation } from "../../packages/investigation/src/budget/report";
import { MeteredProvider } from "../../packages/investigation/src/runtime/metered-provider";
import type {
  BillableRequest,
  ModelPrice,
  PriceManifest,
  Usage,
} from "../../packages/investigation/src/budget/pricing";

const schema = "bill_" + randomUUID().replaceAll("-", "");
const connectionString =
  "postgres://postgres@127.0.0.1:55439/investigation_test";
const admin = new Pool({ connectionString });
const pool = new Pool({
  connectionString,
  options: `-c search_path=${schema},public`,
});
const ledger = new BudgetLedger(pool);
const rates: ModelPrice = {
  maxInputTokens: 100,
  maxOutputTokens: 100,
  inputRate: "2000000",
  cacheReadRate: "40000",
  cacheWriteRate: "2000000",
  outputRate: "8000000",
  reasoningIncludedInOutput: true,
};
const low = {
  ...rates,
  inputRate: "1000000",
  cacheReadRate: "20000",
  cacheWriteRate: "1000000",
  outputRate: "4000000",
};
const manifest = (currency = "CNY"): PriceManifest => ({
  version: "fixture",
  source: "synthetic fixture",
  environment: "test",
  capturedAt: "2026-11-17T00:00:00Z",
  unitScale: 6,
  currency,
  billingBasis: "deepseek-time-of-use",
  models: { "scope:model": rates },
  offPeakModels: { "scope:model": low },
});
const request = (account: string, revision: number): BillableRequest => ({
  attemptId: randomUUID(),
  scope: { investigationId: account, scopeRevision: revision },
  kind: "investigation",
  selection: { provider: "scope", model: "model" },
  messages: [],
  maxOutputTokens: 20,
});
async function account(currency = "CNY", callLimit = 20) {
  const id = randomUUID();
  await pool.query(
    "INSERT INTO budget_accounts(id,currency,unit_scale,limit_units,max_calls) VALUES($1,$2,6,2000000,$3)",
    [id, currency, callLimit],
  );
  return id;
}
beforeAll(async () => {
  await admin.query("CREATE SCHEMA " + schema);
  await applyAllMigrations(pool);
});
afterAll(async () => {
  await pool.end();
  await admin.query("DROP SCHEMA IF EXISTS " + schema + " CASCADE");
  await admin.end();
});
test("a dispatch pins its tariff, prices disjoint token buckets once and attributes continuations to their own round", async () => {
  const id = await account();
  const now = vi
    .spyOn(Date, "now")
    .mockReturnValue(Date.parse("2026-11-20T12:20:00+08:00"));
  const usage: Usage = {
    inputTokens: 10,
    cacheReadTokens: 50,
    outputTokens: 4,
    reasoningTokens: 3,
  };
  const prices = manifest();
  const meter = new MeteredProvider(
    ledger,
    async () => prices,
    async () => ({ response: {}, usage }),
  );
  const first = request(id, 1);
  try {
    await meter.executeMetered(first);
    const firstBill = await billingForInvestigation(pool, id, "CNY", 1);
    expect(firstBill.total).toMatchObject({
      calls: 1,
      settled: "27",
      upperBound: "54",
      tokens: { input: 10, cacheRead: 50, output: 4, reasoning: 3 },
    });
    expect(firstBill.attempts[0]).toMatchObject({
      basis: "off-peak",
      rates: { inputRate: "1000000" },
      revision: 1,
    });
    await expect(meter.executeMetered(first)).rejects.toThrow(
      /already dispatched/,
    );
    now.mockReturnValue(Date.parse("2026-11-20T15:01:00+08:00"));
    await meter.executeMetered(request(id, 2));
    const result = await billingForInvestigation(pool, id, "CNY", 2);
    expect(result.current).toMatchObject({
      calls: 1,
      settled: "54",
      upperBound: "54",
    });
    expect(result.total).toMatchObject({
      calls: 2,
      settled: "81",
      upperBound: "108",
      unknown: "0",
      reserved: "0",
    });
  } finally {
    now.mockRestore();
  }
});
test("a request spanning the vendor time boundary keeps the upper bound, and missing usage stays reserved in original currency", async () => {
  const id = await account("USD");
  const start = Date.parse("2026-11-20T13:59:59+08:00"),
    end = start + 2000;
  const now = vi.spyOn(Date, "now").mockReturnValue(start);
  try {
    const meter = new MeteredProvider(ledger, manifest("USD"), async () => {
      now.mockReturnValue(end);
      return { response: {}, usage: { inputTokens: 10, outputTokens: 4 } };
    });
    await meter.executeMetered(request(id, 1));
    const missing = new MeteredProvider(ledger, manifest("USD"), async () => {
      throw Error("provider usage missing");
    });
    await expect(missing.executeMetered(request(id, 2))).rejects.toThrow(
      "provider usage missing",
    );
    const report = await billingForInvestigation(pool, id, "USD", 2);
    expect(report.total).toMatchObject({
      settled: "52",
      calls: 2,
      upperBoundCalls: 1,
      missingUsageCalls: 1,
      unknown: "360",
    });
    expect(report.current).toMatchObject({
      settled: "0",
      calls: 1,
      unknown: "360",
    });
    expect(report.attempts.find((r) => r.status === "settled")?.basis).toBe(
      "upper-bound",
    );
    expect(
      report.attempts.find((r) => r.status === "unknown")?.amount,
    ).toBeNull();
    const wrong = new MeteredProvider(ledger, manifest("CNY"), async () => ({
      response: {},
      usage: { inputTokens: 1, outputTokens: 1 },
    }));
    await expect(wrong.executeMetered(request(id, 2))).rejects.toThrow(
      /currency/,
    );
  } finally {
    now.mockRestore();
  }
});
test("the installed child cap can exceed the legacy twelve and stays atomic when two callers compete for its final slot", async () => {
  const id = await account("CNY", 13);
  const meter = new MeteredProvider(ledger, manifest(), async () => ({
    response: {},
    usage: { inputTokens: 1, outputTokens: 1 },
  }));
  for (let n = 0; n < 12; n++) await meter.executeMetered(request(id, 1));
  expect(await remainingCalls(pool, id)).toBe(1);
  const outcomes = await Promise.allSettled([
    meter.executeMetered(request(id, 2)),
    meter.executeMetered(request(id, 2)),
  ]);
  expect(outcomes.map((r) => r.status).sort()).toEqual([
    "fulfilled",
    "rejected",
  ]);
  expect((await billingForInvestigation(pool, id, "CNY", 2)).total.calls).toBe(
    13,
  );
});

test("an expired pinned price cannot dispatch and an authoritative receipt with an unpriced cache TTL remains reviewable", async () => {
  const id = await account();
  await ledger.reserve({
    attemptId: "expired-quote-" + id,
    scope: { investigationId: id },
    kind: "investigation",
    maximum: { currency: "CNY", units: 120n },
    quote: { priceExpiresAt: "2000-01-01T00:00:00Z" },
  });
  await expect(ledger.claimDispatch("expired-quote-" + id)).rejects.toThrow(
    /price expired/i,
  );
  await ledger.releaseUnsent("expired-quote-" + id);
  const prices = manifest();
  delete prices.offPeakModels;
  prices.billingBasis = "installer-fixed";
  const receipt = {
    inputTokens: 9,
    outputTokens: 3,
    cacheWriteTokens: 10,
    cacheWrite1hTokens: 4,
  };
  const meter = new MeteredProvider(ledger, prices, async () => ({
    response: {},
    usage: receipt,
  }));
  await expect(meter.executeMetered(request(id, 2))).rejects.toThrow(/TTL/);
  const report = await billingForInvestigation(pool, id, "CNY", 2);
  expect(report.current).toMatchObject({
    settled: "0",
    calls: 1,
    unknown: "360",
    missingUsageCalls: 0,
  });
  expect(report.attempts.find((r) => r.status === "unknown")?.usage).toEqual(
    receipt,
  );
});
