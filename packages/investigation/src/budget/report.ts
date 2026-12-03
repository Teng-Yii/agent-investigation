import type { Pool } from "pg";
import type { Rates } from "./managed-pricing.js";
import type { Usage } from "./pricing.js";

export type BillingBasis =
  | "fixed"
  | "peak"
  | "off-peak"
  | "upper-bound"
  | "manual"
  | "unavailable";
export interface BillingAttempt {
  id: string;
  revision: number | null;
  kind: string;
  provider: string | null;
  model: string | null;
  at: string;
  status: string;
  amount: string | null;
  upperBound: string | null;
  maximum: string;
  usage: Usage | null;
  basis: BillingBasis;
  rates: Rates | null;
  priceSource: string | null;
  priceVersion: string | null;
  inputTierThrough?: number;
}
export interface BillingTotals {
  settled: string;
  upperBound: string;
  reserved: string;
  unknown: string;
  calls: number;
  upperBoundCalls: number;
  missingUsageCalls: number;
  tokens: {
    input: number;
    cacheRead: number;
    cacheWrite: number;
    output: number;
    reasoning: number;
  };
}
export interface BillingSummary {
  currency: string;
  unitScale: 6;
  current: BillingTotals;
  total: BillingTotals;
  attempts: BillingAttempt[];
}
interface BillingRow {
  id: string;
  revision: number | string | null;
  kind: string;
  status: string;
  actual_units: string | null;
  maximum_units: string;
  dispatched: boolean;
  at: Date | string;
  quote: Record<string, unknown> | null;
  usage: Record<string, unknown> | null;
  calculation?: Record<string, unknown> | null;
}
const obj = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const asText = (value: unknown) =>
  typeof value === "string" && value.length ? value : null;
const nat = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

function usageFrom(value: unknown): Usage | null {
  const u = obj(value);
  if (!nat(u.inputTokens) || !nat(u.outputTokens)) return null;
  const result: Usage = {
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
  };
  for (const field of [
    "cacheReadTokens",
    "cacheWriteTokens",
    "cacheWrite1hTokens",
    "reasoningTokens",
  ] as const) {
    if (u[field] !== undefined) {
      if (!nat(u[field])) return null;
      result[field] = u[field];
    }
  }
  return result;
}
function ratesFrom(value: unknown): Rates | null {
  const r = obj(value),
    keys = [
      "inputRate",
      "outputRate",
      "cacheReadRate",
      "cacheWriteRate",
    ] as const;
  if (
    !keys.every((k) => typeof r[k] === "string" && /^\d+$/.test(r[k] as string))
  )
    return null;
  const tested = Object.fromEntries(
    keys.map((k) => [k, r[k]]),
  ) as unknown as Rates;
  if (
    typeof r.cacheWrite1hRate === "string" &&
    /^\d+$/.test(r.cacheWrite1hRate)
  )
    tested.cacheWrite1hRate = r.cacheWrite1hRate;
  return tested;
}
function totals(): BillingTotals {
  return {
    settled: "0",
    upperBound: "0",
    reserved: "0",
    unknown: "0",
    calls: 0,
    upperBoundCalls: 0,
    missingUsageCalls: 0,
    tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0 },
  };
}
function accumulate(
  t: BillingTotals,
  item: BillingAttempt,
  dispatched: boolean,
) {
  const sum = (a: string, b: string) => String(BigInt(a) + BigInt(b));
  if (dispatched) {
    t.calls++;
    if (!item.usage) t.missingUsageCalls++;
  }
  if (item.status === "settled" && item.amount !== null) {
    t.settled = sum(t.settled, item.amount);
    t.upperBound = sum(t.upperBound, item.upperBound ?? item.amount);
    if (item.basis === "upper-bound" || item.basis === "unavailable")
      t.upperBoundCalls++;
  }
  if (item.status === "reserved") t.reserved = sum(t.reserved, item.maximum);
  if (item.status === "unknown") t.unknown = sum(t.unknown, item.maximum);
  if (item.usage) {
    t.tokens.input += item.usage.inputTokens;
    t.tokens.output += item.usage.outputTokens;
    t.tokens.cacheRead += item.usage.cacheReadTokens ?? 0;
    t.tokens.cacheWrite += item.usage.cacheWriteTokens ?? 0;
    t.tokens.reasoning += item.usage.reasoningTokens ?? 0;
  }
}
export function summarizeBilling(
  currency: string,
  revision: number,
  rows: BillingRow[],
): BillingSummary {
  const current = totals(),
    total = totals();
  const attempts = rows.map((row) => {
    const quote = obj(row.quote),
      calc = obj(row.calculation),
      model = obj(quote.selection);
    const known = calc.basis;
    const basis: BillingBasis =
      row.usage?.source === "manual-attestation"
        ? "manual"
        : known === "peak" ||
            known === "off-peak" ||
            known === "upper-bound" ||
            known === "unavailable" ||
            known === "fixed"
          ? known
          : quote.billingBasis === "peak-price-upper-bound"
            ? "upper-bound"
            : quote.billingBasis === "fixed" ||
                quote.billingBasis === "installer-fixed"
              ? "fixed"
              : "unavailable";
    const r = Number(row.revision);
    const recordedUpper = asText(calc.peakUnits);
    const item: BillingAttempt = {
      id: row.id,
      revision: Number.isSafeInteger(r) && r > 0 ? r : null,
      kind: row.kind,
      provider: asText(model.provider),
      model: asText(model.model),
      at: new Date(row.at).toISOString(),
      status: row.status,
      amount: row.actual_units,
      upperBound:
        row.status === "settled"
          ? recordedUpper && /^\d+$/.test(recordedUpper)
            ? recordedUpper
            : row.actual_units
          : null,
      maximum: row.maximum_units,
      usage: usageFrom(row.usage),
      basis,
      rates: ratesFrom(calc.rates ?? quote.modelPrice),
      priceSource: asText(quote.source),
      priceVersion: asText(quote.version),
      ...(nat(calc.inputTierThrough)
        ? { inputTierThrough: calc.inputTierThrough }
        : {}),
    };
    accumulate(total, item, row.dispatched);
    if (item.revision === revision) accumulate(current, item, row.dispatched);
    return item;
  });
  return { currency, unitScale: 6, current, total, attempts };
}

export async function billingForInvestigation(
  pool: Pool,
  id: string,
  currency: string,
  revision: number,
) {
  const result = await pool.query<BillingRow>(
    `SELECT a.id,a.kind,a.status,a.actual_units,a.maximum_units,a.quote,a.usage,a.billing_calculation AS calculation,
     a.dispatched_at IS NOT NULL AS dispatched,COALESCE(a.dispatched_at,a.created_at) AS at,
     COALESCE(a.quote->>'scopeRevision',s.scope_revision::text) AS revision
     FROM budget_attempts a LEFT JOIN investigation_sessions s
       ON s.session_id=a.quote->>'sessionId' AND s.investigation_id=a.account_id
     WHERE a.account_id=$1 ORDER BY a.created_at DESC,a.id DESC`,
    [id],
  );
  return summarizeBilling(currency, revision, result.rows);
}
