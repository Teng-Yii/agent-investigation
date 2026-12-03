import { LlmAdapter } from "@deepseek-ai/dsh-llm";
import { Pool } from "pg";
import { readFile, writeFile, appendFile } from "node:fs/promises";
import { MaterialStore } from "../../packages/investigation/dist/materials/store.js";
import { InvestigationService } from "../../packages/investigation/dist/investigation/service.js";
import { DshInvestigationRunner } from "../../packages/investigation/dist/runtime/investigation-runner.js";
import { BudgetLedger } from "../../packages/investigation/dist/budget/ledger.js";
import { MeteredProvider } from "../../packages/investigation/dist/runtime/metered-provider.js";
import { installMetering } from "../../packages/investigation/dist/runtime/dsh-metering.js";
import { resolveBudgetScope } from "../../packages/investigation/dist/runtime/budget-scope.js";
import { RoutingService } from "../../packages/investigation/dist/routing/service.js";
import { inspectSession } from "../../packages/investigation/dist/runtime/session-recovery.js";
export const name = "citation-review-fixture";
export const inject = [
  "agents",
  "tools",
  "llm",
  "agentLoop",
  "sessionPersistence",
  "compaction",
  "systemPrompt",
];
export function apply(ctx) {
  const p = new Pool({
    connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
    options: "-c search_path=" + process.env.CITATION_SCHEMA + ",public",
  });
  let calls = 0,
    scenario;
  class Adapter extends LlmAdapter {
    async resolveModel(provider, id) {
      return {
        provider,
        id,
        name: id,
        context: { contextWindow: 100000 },
        defaultMaxTokens: 2048,
      };
    }
    async *stream(options) {
      calls++;
      await appendFile(
        process.env.CITATION_TRACE,
        JSON.stringify({
          sessionId: options.sessionId,
          model: options.model,
          messages: options.messages,
        }) + "\n",
      );
      const review = options.messages
        .flatMap((m) => m.content ?? [])
        .find(
          (b) => b.type === "text" && b.text.startsWith("CITATION_REVIEW_V1\n"),
        );
      let report = scenario.draft;
      if (review) {
        if (scenario.mode === "missing")
          report = {
            ...scenario.corrected,
            hypotheses: [],
            missing: ["缺少支撑该假设的独立观测，保留待核查"],
          };
        else report = structuredClone(scenario.corrected);
        if (scenario.mode === "invalid-hash")
          report.hypotheses[1].evidence[0].hash = "0".repeat(64);
        if (scenario.mode === "invalid-range")
          report.hypotheses[1].evidence[0].endLine = 999;
      } else if (
        calls > 1 &&
        ["format-first", "recorded-classification", "web-format"].includes(
          scenario.mode,
        )
      )
        report = scenario.corrected;
      const text =
        calls === 1 && scenario.markdown
          ? scenario.markdown
          : (calls === 1 && scenario.mode === "format-first") ||
              (review && scenario.mode === "bad-review")
            ? "{broken"
            : JSON.stringify(report);
      yield { type: "block-start", index: 0, blockType: "text" };
      yield { type: "text-delta", index: 0, text };
      yield { type: "block-end", index: 0, block: { type: "text", text } };
      if (!(review && scenario.mode === "unknown-review"))
        yield { type: "usage", usage: { inputTokens: 10, outputTokens: 3 } };
      yield { type: "finish", reason: { kind: "stop" } };
    }
  }
  ctx.llm.registerAdapter(["citation-fixture"], new Adapter());
  const selection = { provider: "citation-fixture", model: "fixture" };
  const prices = {
    version: "citation-fixture",
    environment: "test",
    currency: "CNY",
    unitScale: 6,
    source: "fixture",
    capturedAt: "2026-11-17T00:00:00Z",
    models: {
      "citation-fixture:fixture": {
        maxInputTokens: 1000,
        maxOutputTokens: 2048,
        inputRate: "1000000",
        outputRate: "2000000",
        cacheReadRate: "500000",
        cacheWriteRate: "1000000",
        reasoningIncludedInOutput: true,
      },
    },
  };
  installMetering(
    ctx,
    new MeteredProvider(new BudgetLedger(p), prices, async () => {
      throw Error("stream only");
    }),
    (sid) => resolveBudgetScope(p, sid),
  );
  const routing = new RoutingService(p, [
    {
      id: "fixture",
      selection,
      qualified: true,
      qualityTier: 1,
      maximumPerCall: { currency: "CNY", units: 5096n },
    },
  ]);
  const runner = new DshInvestigationRunner(
    ctx,
    p,
    new MaterialStore(p),
    selection,
    undefined,
    routing,
  );
  void (async () => {
    try {
      scenario = JSON.parse(await readFile(process.env.CITATION_INPUT, "utf8"));
      let lastInput;
      const service = new InvestigationService(
        p,
        new MaterialStore(p),
        (input) => {
          lastInput = input;
          return runner.run(input);
        },
      );
      const result = await service.run(scenario.id);
      const bindings = (
        await p.query(
          "SELECT session_id FROM investigation_sessions WHERE investigation_id=$1",
          [scenario.id],
        )
      ).rows;
      const sessionId = bindings[0]?.session_id;
      const recovered = sessionId ? await inspectSession(ctx, sessionId) : null;
      let events = [];
      if (sessionId) {
        const h = await ctx.sessionPersistence.open(sessionId, "read");
        try {
          events = (await h.read()).events;
        } finally {
          await h.close();
        }
      }
      let replay, replayError;
      if (
        scenario.mode === "invalid-hash" ||
        scenario.mode === "invalid-range"
      ) {
        try {
          replay = await runner.run(lastInput);
        } catch (error) {
          replayError = String(error);
        }
      }
      await writeFile(
        process.env.CITATION_RESULT,
        JSON.stringify({
          result,
          recovered,
          events,
          calls,
          replay,
          replayError,
        }),
      );
    } catch (error) {
      await writeFile(
        process.env.CITATION_RESULT,
        JSON.stringify({ error: String(error), calls }),
      );
    }
  })();
  ctx.effect(() => () => p.end());
}
