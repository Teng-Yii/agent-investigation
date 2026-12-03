import type { ReserveInput, Money } from "./types.js";
import type { ModelSelection } from "../runtime/port.js";
export interface BillableRequest {
  attemptId: string;
  sessionId?: string;
  scope: ReserveInput["scope"];
  kind: ReserveInput["kind"];
  selection: ModelSelection;
  messages: unknown[];
  maxOutputTokens: number;
}
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Included in cacheWriteTokens. */
  cacheWrite1hTokens?: number;
  reasoningTokens?: number;
}
export interface CallResult {
  response: unknown;
  usage: Usage;
  requestId?: string;
}
export interface TokenRates {
  inputRate: string;
  outputRate: string;
  cacheReadRate: string;
  cacheWriteRate: string;
  cacheWrite1hRate?: string;
}
export interface ModelPrice extends TokenRates {
  /** A tier's rates apply to the whole call, up to its inclusive prompt-token ceiling. */
  inputTiers?: (TokenRates & { through: number })[];
  reservationOutputTokens?: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  reasoningIncludedInOutput: boolean;
  reasoningRate?: string;
}
export interface PriceManifest {
  billingBasis?:
    | "peak-price-upper-bound"
    | "deepseek-time-of-use"
    | "installer-fixed";
  offPeakModels?: Record<string, ModelPrice>;
  /** Last instant at which a new dispatch is admitted using this quote. */
  expiresAt?: string;
  version: string;
  environment: "test" | "real";
  currency: string;
  unitScale: number;
  source: string;
  capturedAt: string;
  models: Record<string, ModelPrice>;
}

function integer(n: number): void {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error("Invalid usage count");
}
function rate(value: string | undefined): bigint {
  if (value === undefined || !/^\d+$/.test(value))
    throw new Error("Missing or invalid price rate");
  return BigInt(value);
}
export function modelPrice(
  request: BillableRequest,
  prices: PriceManifest,
): ModelPrice {
  const price =
    prices.models[`${request.selection.provider}:${request.selection.model}`];
  if (!price) throw new Error("Missing model price");
  if (
    !Number.isSafeInteger(price.maxInputTokens) ||
    price.maxInputTokens <= 0 ||
    !Number.isSafeInteger(price.maxOutputTokens) ||
    price.maxOutputTokens <= 0
  )
    throw new Error("Unknown model token upper bound");
  if (
    !Number.isSafeInteger(request.maxOutputTokens) ||
    request.maxOutputTokens <= 0 ||
    request.maxOutputTokens > price.maxOutputTokens
  )
    throw new Error("Invalid output upper bound");
  if (
    price.reservationOutputTokens !== undefined &&
    (!Number.isSafeInteger(price.reservationOutputTokens) ||
      price.reservationOutputTokens < request.maxOutputTokens ||
      price.reservationOutputTokens > price.maxOutputTokens)
  )
    throw Error("Invalid reservation output ceiling");
  if (!price.reasoningIncludedInOutput)
    throw new Error("Separate reasoning cap is not qualified for hard budgets");
  if (price.inputTiers) {
    let through = 0;
    for (const tier of price.inputTiers) {
      if (
        !Number.isSafeInteger(tier.through) ||
        tier.through <= through ||
        tier.through > price.maxInputTokens
      )
        throw Error("Invalid input tier ceiling");
      through = tier.through;
    }
    if (through !== price.maxInputTokens)
      throw Error(
        "Price tiers must cover the complete approved input capacity",
      );
  }
  return price;
}
function charged(weighted: bigint, currency: string): Money {
  return { currency, units: (weighted + 999999n) / 1000000n };
}
export function estimateMaximum(
  request: BillableRequest,
  prices: PriceManifest,
): Money {
  const p = modelPrice(request, prices);
  // Reserve before usage is available; cache writes and upper context bands may be the most expensive.
  const rates = p.inputTiers ?? [p];
  const highest = (values: bigint[]) =>
    values.reduce((a, b) => (a > b ? a : b));
  const maxInputRate = highest(
    rates.flatMap((r) => [
      rate(r.inputRate),
      rate(r.cacheReadRate),
      rate(r.cacheWriteRate),
      ...(r.cacheWrite1hRate !== undefined ? [rate(r.cacheWrite1hRate)] : []),
    ]),
  );
  return charged(
    BigInt(p.maxInputTokens) * maxInputRate +
      BigInt(p.reservationOutputTokens ?? request.maxOutputTokens) *
        highest(rates.map((r) => rate(r.outputRate))),
    prices.currency,
  );
}
export class UnpricedUsage extends Error {}

export function usageRates(
  p: ModelPrice,
  usage: Usage,
): TokenRates & { through?: number } {
  if (!p.inputTiers) return p;
  const total =
    usage.inputTokens +
    (usage.cacheReadTokens ?? 0) +
    (usage.cacheWriteTokens ?? 0);
  const tier = p.inputTiers.find((row) => row.through >= total);
  if (!Number.isSafeInteger(total) || !tier)
    throw new UnpricedUsage("No approved price tier for returned input usage");
  return tier;
}
export function priceUsage(
  request: BillableRequest,
  prices: PriceManifest,
  usage: Usage,
): Money {
  if (
    !usage ||
    usage.inputTokens === undefined ||
    usage.outputTokens === undefined
  )
    throw new Error("Missing authoritative usage");
  for (const count of [
    usage.inputTokens,
    usage.outputTokens,
    usage.cacheReadTokens ?? 0,
    usage.cacheWriteTokens ?? 0,
    usage.reasoningTokens ?? 0,
    usage.cacheWrite1hTokens ?? 0,
  ])
    integer(count);
  if ((usage.reasoningTokens ?? 0) > usage.outputTokens)
    throw new Error("Inconsistent reasoning usage");
  const written = usage.cacheWriteTokens ?? 0,
    long = usage.cacheWrite1hTokens ?? 0;
  if (long > written) throw Error("Invalid cache TTL token counts");
  const p = usageRates(modelPrice(request, prices), usage);
  if (
    (long > 0 && p.cacheWrite1hRate === undefined) ||
    (written > 0 &&
      p.cacheWrite1hRate !== undefined &&
      p.cacheWrite1hRate !== p.cacheWriteRate &&
      usage.cacheWrite1hTokens === undefined)
  )
    throw new UnpricedUsage("Cache write TTL usage or price is unavailable");
  return charged(
    BigInt(usage.inputTokens) * rate(p.inputRate) +
      BigInt(usage.cacheReadTokens ?? 0) * rate(p.cacheReadRate) +
      BigInt(written - long) * rate(p.cacheWriteRate) +
      BigInt(long) * rate(p.cacheWrite1hRate ?? p.cacheWriteRate) +
      BigInt(usage.outputTokens) * rate(p.outputRate),
    prices.currency,
  );
}
