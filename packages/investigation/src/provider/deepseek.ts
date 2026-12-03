import { isDeepStrictEqual } from "node:util";
import {
  cnyRateUnits,
  validatePriceSnapshot,
  type DeepSeekPriceSnapshot,
} from "./deepseek-prices.js";
import { fileURLToPath } from "node:url";
import type { PriceManifest } from "../budget/pricing.js";
import { estimateMaximum } from "../budget/pricing.js";
import type { ModelCapability } from "../routing/model-capabilities.js";
export const OFFICIAL_BASE = "https://api.deepseek.com/anthropic";
export interface ContextExperiment {
  windowTokens: number;
  thresholdPercent: number;
}
export interface RealAuthorization {
  contextExperiment?: ContextExperiment;
  totalUnits: string;
  maxCalls: number;
  model: "deepseek-flash" | "deepseek-v4-pro";
}
export interface ProviderRuntime {
  contextExperiment?: ContextExperiment;
  mode: "demo" | "real";
  prices: PriceManifest;
  capabilities: ModelCapability[];
  billingBasis: "synthetic" | "peak-price-upper-bound";
  authorization?: RealAuthorization & { accountId: string; expiresAt: string };
  defaultRunUnits: string;
  priceExpiresAt?: string;
  priceSnapshot?: DeepSeekPriceSnapshot;
}
export function parseRealAuthorization(args: string[]): RealAuthorization {
  const value = (flag: string) => {
    const i = args.indexOf(flag);
    return i < 0 ? undefined : args[i + 1];
  };
  const amount = value("--budget-cny"),
    calls = value("--max-calls"),
    model = value("--model") ?? "deepseek-flash";
  if (
    !args.includes("--allow-paid") ||
    !amount ||
    !/^\d+(\.\d{1,6})?$/.test(amount) ||
    !calls ||
    !/^\d+$/.test(calls) ||
    !["deepseek-flash", "deepseek-v4-pro"].includes(model)
  )
    throw Error(
      "Explicit --allow-paid --budget-cny AMOUNT --max-calls COUNT required",
    );
  const [whole, decimal = ""] = amount.split("."),
    units = BigInt(whole) * 1000000n + BigInt(decimal.padEnd(6, "0"));
  if (
    units <= 0n ||
    units > 100000000n ||
    Number(calls) < 1 ||
    Number(calls) > (args.includes("--team") ? 36 : 12)
  )
    throw Error(
      "Pilot budget must be positive and at most CNY 100; calls 1–12 (team: 1–36)",
    );
  const window = value("--context-test-window"),
    threshold = value("--context-test-threshold");
  let contextExperiment: ContextExperiment | undefined;
  if (window !== undefined || threshold !== undefined) {
    if (
      !window ||
      !threshold ||
      !/^\d+$/.test(window) ||
      !/^\d+$/.test(threshold)
    )
      throw Error("Both explicit context test flags are required");
    contextExperiment = {
      windowTokens: Number(window),
      thresholdPercent: Number(threshold),
    };
    if (
      contextExperiment.windowTokens < 16000 ||
      contextExperiment.windowTokens > 131072 ||
      contextExperiment.thresholdPercent < 20 ||
      contextExperiment.thresholdPercent > 75 ||
      (contextExperiment.windowTokens * contextExperiment.thresholdPercent) /
        100 <
        7048
    )
      throw Error(
        "Context test budget cannot preserve required recent context",
      );
  }
  return {
    ...(contextExperiment ? { contextExperiment } : {}),
    totalUnits: units.toString(),
    maxCalls: Number(calls),
    model: model as RealAuthorization["model"],
  };
}
export function buildRealConfig(
  listing: unknown,
  authorization: RealAuthorization,
  snapshot: unknown,
  now = new Date(),
): ProviderRuntime {
  const audited = validatePriceSnapshot(snapshot, now);
  const reviewedModel = audited.models[authorization.model];
  const m = (listing as { data?: any[] })?.data?.find(
    (m) => m.id === authorization.model,
  );
  if (
    !reviewedModel ||
    !m ||
    m.context_window !== reviewedModel.contextWindow ||
    m.max_output_tokens !== reviewedModel.maxOutputTokens ||
    !Number.isSafeInteger(m.context_window) ||
    m.context_window <= 0 ||
    m.context_window > 1048576 ||
    !Number.isSafeInteger(m.max_output_tokens) ||
    m.max_output_tokens < 2048 ||
    m.max_output_tokens > 393216 ||
    !m.input_modalities?.includes("text")
  )
    throw Error("Required authoritative model ceilings unavailable or changed");
  if (
    authorization.contextExperiment &&
    authorization.contextExperiment.windowTokens > m.context_window
  )
    throw Error("Context test window exceeds provider capacity");
  const rates = reviewedModel.peakCNYRates;
  const prices: PriceManifest = {
    version: audited.version,
    environment: "real",
    currency: "CNY",
    unitScale: 6,
    source: audited.source,
    capturedAt: audited.capturedAt,
    billingBasis: "peak-price-upper-bound",
    models: {
      ["deepseek-official:" + authorization.model]: {
        maxInputTokens: m.context_window,
        maxOutputTokens: m.max_output_tokens,
        reservationOutputTokens: m.max_output_tokens,
        inputRate: cnyRateUnits(rates.input),
        cacheReadRate: cnyRateUnits(rates.cacheRead),
        cacheWriteRate: cnyRateUnits(rates.input),
        outputRate: cnyRateUnits(rates.output),
        reasoningIncludedInOutput: true,
      },
    },
  };
  const selection = {
      provider: "deepseek-official",
      model: authorization.model,
      effort: "off",
    },
    maximum = estimateMaximum(
      {
        attemptId: "estimate",
        scope: { investigationId: "estimate" },
        kind: "investigation",
        selection,
        messages: [],
        maxOutputTokens: 2048,
      },
      prices,
    ),
    total = BigInt(authorization.totalUnits);
  if (total - total / 10n < maximum.units)
    throw Error(
      "Authorized budget cannot cover conservative single-call reservation",
    );
  return {
    mode: "real",
    ...(authorization.contextExperiment
      ? { contextExperiment: authorization.contextExperiment }
      : {}),
    prices,
    priceExpiresAt: audited.expiresAt,
    priceSnapshot: audited,
    billingBasis: "peak-price-upper-bound",
    capabilities: [
      {
        id: authorization.model,
        selection,
        qualityTier: 1,
        qualified: true,
        qualification: "verified",
        maximumPerCall: maximum,
      },
    ],
    defaultRunUnits: authorization.totalUnits,
  };
}
export function realProviderPatch() {
  return `- id: llm-deepseek
  disabled: true
- insert:
    - id: authoritative-deepseek
      name: ${JSON.stringify(fileURLToPath(new URL("./authoritative-deepseek.js", import.meta.url)))}
      config:
        baseURL: ${OFFICIAL_BASE}
        apiKeyEnv: DEEPSEEK_API_KEY
        thinking: disabled
        reasoningEffort: off
        maxTokens: 2048
        retryPolicy:
          mode: normal
          maxRetries: 0
`;
}
/** Authenticated discovery only when called by an explicitly authorized real launcher. No response bodies/headers enter errors. */
export async function discoverModels(
  key: string,
  transport: typeof fetch = fetch,
): Promise<unknown> {
  let response: Response;
  try {
    response = await transport("https://api.deepseek.com/models", {
      headers: { Authorization: "Bearer " + key },
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    throw Error("DeepSeek model discovery transport failed");
  }
  if (!response.ok)
    throw Error("DeepSeek model discovery HTTP " + response.status);
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw Error("DeepSeek model discovery response invalid");
  }
  return data;
}
export function runtimeFromEnvironment(
  environment: NodeJS.ProcessEnv,
  demo: ProviderRuntime,
): ProviderRuntime {
  if (environment.INVESTIGATION_PROVIDER_MODE !== "real") return demo;
  let c: ProviderRuntime;
  try {
    c = JSON.parse(environment.INVESTIGATION_PROVIDER_CONFIG ?? "");
    for (const m of c.capabilities)
      m.maximumPerCall.units = BigInt(m.maximumPerCall.units);
  } catch {
    throw Error("Invalid non-secret provider configuration");
  }
  if (
    !c.priceExpiresAt ||
    !Number.isFinite(Date.parse(c.priceExpiresAt)) ||
    Date.parse(c.priceExpiresAt) <= Date.now() ||
    c.mode !== "real" ||
    c.prices.environment !== "real" ||
    c.prices.currency !== "CNY" ||
    !c.authorization?.accountId ||
    !Number.isFinite(Date.parse(c.authorization.expiresAt)) ||
    Date.parse(c.authorization.expiresAt) <= Date.now() ||
    c.capabilities.length !== 1 ||
    c.capabilities[0].selection.provider !== "deepseek-official" ||
    !["deepseek-flash", "deepseek-v4-pro"].includes(
      c.capabilities[0].selection.model,
    )
  )
    throw Error("Unqualified or expired real configuration");
  const snapshot = validatePriceSnapshot(c.priceSnapshot);
  if (
    c.priceExpiresAt !== snapshot.expiresAt ||
    c.prices.source !== snapshot.source ||
    c.prices.version !== snapshot.version ||
    c.prices.capturedAt !== snapshot.capturedAt ||
    c.prices.unitScale !== 6 ||
    c.prices.billingBasis !== "peak-price-upper-bound" ||
    c.billingBasis !== "peak-price-upper-bound"
  )
    throw Error("Unqualified real price configuration");
  const m = snapshot.models[c.authorization.model];
  if (
    !m ||
    Date.parse(c.authorization.expiresAt) > Date.parse(snapshot.expiresAt)
  )
    throw Error("Real authorization exceeds reviewed price snapshot");
  const expected = buildRealConfig(
    {
      data: [
        {
          id: c.authorization.model,
          context_window: m.contextWindow,
          max_output_tokens: m.maxOutputTokens,
          input_modalities: ["text"],
        },
      ],
    },
    c.authorization,
    snapshot,
  );
  if (
    !isDeepStrictEqual(c.prices, expected.prices) ||
    !isDeepStrictEqual(c.capabilities, expected.capabilities) ||
    c.defaultRunUnits !== expected.defaultRunUnits ||
    !isDeepStrictEqual(c.contextExperiment, expected.contextExperiment)
  )
    throw Error(
      "Real prices or reservations differ from reviewed price snapshot",
    );
  return c;
}

export function publicRuntime(runtime: ProviderRuntime) {
  return {
    mode: runtime.mode,
    contextExperiment: runtime.contextExperiment ?? null,
    billingBasis: runtime.billingBasis,
    models: runtime.capabilities.map((c) => c.selection.model),
    defaultRunUnits: runtime.defaultRunUnits,
    totalUnits: runtime.authorization?.totalUnits ?? null,
    maxCalls: runtime.authorization?.maxCalls ?? null,
    expiresAt: runtime.authorization?.expiresAt ?? null,
    experimentId: runtime.authorization?.accountId ?? null,
  };
}
