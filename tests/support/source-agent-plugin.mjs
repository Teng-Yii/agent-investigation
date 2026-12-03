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
import { teamDispatchAllowed } from "../../packages/investigation/dist/team/dispatch.js";
export const name = "source-agent-fixture";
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
    options: "-c search_path=" + process.env.SOURCE_SCHEMA + ",public",
  });
  const result = (messages, id) => {
    const m = messages.find((m) => m.role === "tool" && m.toolCallId === id);
    if (!m) return;
    if (m.isError) throw Error("Fixture tool failed");
    return JSON.parse(
      m.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join(""),
    );
  };
  const tool = function* (name, args, id) {
    yield { type: "block-start", index: 0, blockType: "tool-call" };
    yield {
      type: "tool-call-delta",
      index: 0,
      id,
      name,
      argumentsDelta: JSON.stringify(args),
    };
    yield {
      type: "block-end",
      index: 0,
      block: { type: "tool-call", id, name, arguments: JSON.stringify(args) },
    };
    yield { type: "usage", usage: { inputTokens: 10, outputTokens: 3 } };
    yield { type: "finish", reason: { kind: "tool-calls" } };
  };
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
      await appendFile(
        process.env.SOURCE_TRACE,
        JSON.stringify({
          sessionId: options.sessionId,
          messages: options.messages,
          tools: options.tools,
        }) + "\n",
      );
      const listed = result(options.messages, "sources");
      if (!listed) {
        yield* tool("source_list", {}, "sources");
        return;
      }
      const checked = result(options.messages, "inspect");
      if (!checked) {
        yield* tool("source_inspect", { sourceId: listed[0].id }, "inspect");
        return;
      }
      const collected = result(options.messages, "collect");
      if (!collected) {
        yield* tool(
          "source_collect",
          {
            sourceId: listed[0].id,
            request:
              listed[0].kind === "web"
                ? { kind: "web", action: listed[0].capabilities.actions[0] }
                : {
                    kind: "mcp",
                    tool: checked.tools[0].name,
                    arguments: { query: "r1" },
                  },
          },
          "collect",
        );
        return;
      }
      const read = result(options.messages, "read");
      if (!read) {
        yield* tool("material_read", collected.ref, "read");
        return;
      }
      const text = JSON.stringify({
        facts: [
          {
            text:
              listed[0].kind === "web"
                ? "观测原文为“" + read.text.trim() + "”。"
                : "采集快照记录了请求超时现象",
            evidence: [read.ref],
          },
        ],
        hypotheses: [],
        missing: ["尚需核对超时根因"],
        conflicts: [],
        nextChecks: ["核对调用链与分段计时"],
      });
      yield { type: "block-start", index: 0, blockType: "text" };
      yield { type: "text-delta", index: 0, text };
      yield { type: "block-end", index: 0, block: { type: "text", text } };
      yield { type: "usage", usage: { inputTokens: 10, outputTokens: 3 } };
      yield { type: "finish", reason: { kind: "stop" } };
    }
  }
  ctx.llm.registerAdapter(["source-fixture"], new Adapter());
  const prices = {
    version: "source-fixture",
    environment: "test",
    currency: "CNY",
    unitScale: 6,
    source: "fixture",
    capturedAt: "2026-11-17T00:00:00Z",
    models: {
      "source-fixture:fixture": {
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
    async (sid) => {
      const scope = await resolveBudgetScope(p, sid);
      return scope && (await teamDispatchAllowed(p, scope.investigationId))
        ? scope
        : undefined;
    },
  );
  void (async () => {
    try {
      const { id } = JSON.parse(
        await readFile(process.env.SOURCE_INPUT, "utf8"),
      );
      const runner = new DshInvestigationRunner(ctx, p, new MaterialStore(p), {
        provider: "source-fixture",
        model: "fixture",
      });
      const service = new InvestigationService(
        p,
        new MaterialStore(p),
        (input) => runner.run({ ...input, memoryEnabled: false }),
      );
      const out = await service.run(id);
      await writeFile(process.env.SOURCE_RESULT, JSON.stringify(out));
    } catch (error) {
      await writeFile(
        process.env.SOURCE_RESULT,
        JSON.stringify({ error: String(error) }),
      );
    }
  })();
  ctx.effect(() => () => p.end());
}
