import type { BudgetLedger } from "../budget/ledger.js";
import {
  estimateMaximum,
  priceUsage,
  usageRates,
  UnpricedUsage,
  modelPrice,
  type ModelPrice,
  type PriceManifest,
  type BillableRequest,
  type CallResult,
  type Usage,
} from "../budget/pricing.js";
import { deepseekWindow } from "../budget/time-window.js";
import { validatePricing } from "../budget/preflight.js";
import type { StreamChunk } from "@deepseek-ai/dsh-llm";
export class MeteredProvider {
  constructor(
    private readonly ledger: BudgetLedger,
    private readonly pricing:
      | PriceManifest
      | ((request: BillableRequest) => Promise<PriceManifest>),
    private readonly transport: (
      request: BillableRequest,
    ) => Promise<CallResult>,
    private readonly mode: "test" | "real" = "test",
  ) {
    if (typeof pricing !== "function") validatePricing(pricing, mode);
  }
  get managedRoutes(): boolean {
    return typeof this.pricing === "function";
  }
  private async begin(request: BillableRequest) {
    const prices =
      typeof this.pricing === "function"
        ? await this.pricing(request)
        : this.pricing;
    validatePricing(prices, this.mode);
    const maximum = estimateMaximum(request, prices);
    const selected = modelPrice(request, prices);
    const offPeak =
      prices.offPeakModels?.[
        request.selection.provider + ":" + request.selection.model
      ];
    if (prices.billingBasis === "deepseek-time-of-use") {
      if (!offPeak) throw Error("Missing DeepSeek off-peak prices");
      for (const key of [
        "inputRate",
        "cacheReadRate",
        "cacheWriteRate",
        "outputRate",
      ] as const)
        if (
          !/^\d+$/.test(offPeak[key]) ||
          BigInt(offPeak[key]) > BigInt(selected[key])
        )
          throw Error("Invalid off-peak price bound");
    }
    if (prices.expiresAt && Date.parse(prices.expiresAt) <= Date.now())
      throw Error("Model price expired");
    await this.ledger.reserve({
      scope: request.scope,
      attemptId: request.attemptId,
      kind: request.kind,
      maximum,
      unitScale: prices.unitScale,
      quote: {
        ...(request.sessionId ? { sessionId: request.sessionId } : {}),
        ...(request.scope.scopeRevision
          ? { scopeRevision: request.scope.scopeRevision }
          : {}),
        ...(offPeak ? { offPeakPrice: offPeak } : {}),
        billingBasis: prices.billingBasis ?? "fixed",
        version: prices.version,
        source: prices.source,
        capturedAt: prices.capturedAt,
        ...(prices.expiresAt ? { priceExpiresAt: prices.expiresAt } : {}),
        currency: prices.currency,
        unitScale: prices.unitScale,
        selection: request.selection,
        maxOutputTokens: request.maxOutputTokens,
        modelPrice:
          prices.models[
            `${request.selection.provider}:${request.selection.model}`
          ],
      },
    });
    let claimed: boolean;
    const start = Date.now();
    try {
      if (prices.expiresAt && Date.parse(prices.expiresAt) <= start)
        throw Error("Model price expired before dispatch");
      claimed = await this.ledger.claimDispatch(request.attemptId);
    } catch (error) {
      await this.ledger.releaseUnsent(request.attemptId);
      throw error;
    }
    if (!claimed) throw new Error("Attempt already dispatched or finalized");
    return { prices, selected, offPeak, start };
  }
  private async settle(
    request: BillableRequest,
    usage: Usage,
    quote: {
      prices: PriceManifest;
      selected: ModelPrice;
      offPeak?: ModelPrice;
      start: number;
    },
  ) {
    const { prices, selected, offPeak, start } = quote;
    const end = Date.now();
    const basis =
      prices.billingBasis === "deepseek-time-of-use"
        ? deepseekWindow(start, end)
        : prices.billingBasis === "peak-price-upper-bound"
          ? "upper-bound"
          : "fixed";
    let peak;
    try {
      peak = priceUsage(request, prices, usage);
    } catch (error) {
      if (error instanceof UnpricedUsage)
        await this.ledger.markUnknown(request.attemptId, { ...usage });
      throw error;
    }
    const amount =
      basis === "off-peak"
        ? priceUsage(
            request,
            { ...prices, models: prices.offPeakModels! },
            usage,
          )
        : peak;
    const chosen = basis === "off-peak" ? offPeak! : selected;
    const {
      inputRate,
      cacheReadRate,
      cacheWriteRate,
      cacheWrite1hRate,
      outputRate,
      through,
    } = usageRates(chosen, usage);
    await this.ledger.settle(
      request.attemptId,
      amount,
      { ...usage },
      {
        basis,
        rates: {
          inputRate,
          cacheReadRate,
          cacheWriteRate,
          outputRate,
          ...(cacheWrite1hRate ? { cacheWrite1hRate } : {}),
        },
        ...(through ? { inputTierThrough: through } : {}),
        peakUnits: peak.units.toString(),
        finishedAt: new Date(end).toISOString(),
      },
    );
  }
  async executeMetered(request: BillableRequest): Promise<CallResult> {
    const quote = await this.begin(request);
    try {
      const result = await this.transport(request);
      await this.settle(request, result.usage, quote);
      return result;
    } catch (error) {
      await this.ledger.markUnknown(request.attemptId);
      throw error;
    }
  }
  async *streamMetered(
    request: BillableRequest,
    next: () => AsyncIterable<StreamChunk>,
  ): AsyncGenerator<StreamChunk, void, unknown> {
    const quote = await this.begin(request);
    let settled = false;
    let usage: Usage | undefined;
    let terminal: StreamChunk | undefined;
    try {
      for await (const chunk of next()) {
        if (chunk.type === "usage") usage = chunk.usage;
        if (chunk.type === "finish") {
          terminal = chunk;
          break;
        }
        yield chunk;
      }
      if (
        terminal?.type === "finish" &&
        (terminal.reason.kind === "error" || terminal.reason.kind === "aborted")
      ) {
        const raw = terminal.reason.failure.code;
        const code = /^[A-Z_0-9]{1,64}$/.test(raw) ? raw : "UNKNOWN";
        throw new Error(
          `Provider stream failed: ${code} (usage not authoritative)`,
        );
      }
      if (!terminal || !usage)
        throw new Error("Missing terminal event or authoritative usage");
      await this.settle(request, usage, quote);
      settled = true;
      yield terminal;
    } finally {
      if (!settled) await this.ledger.markUnknown(request.attemptId);
    }
  }
}
