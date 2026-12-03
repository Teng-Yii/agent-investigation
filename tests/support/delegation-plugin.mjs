import { appendFile, readFile, writeFile } from "node:fs/promises";
import { Pool } from "pg";
import { LlmAdapter } from "@deepseek-ai/dsh-llm";
import { BudgetLedger } from "../../packages/investigation/dist/budget/ledger.js";
import { InvestigationService } from "../../packages/investigation/dist/investigation/service.js";
import { MaterialStore } from "../../packages/investigation/dist/materials/store.js";
import { DshInvestigationRunner } from "../../packages/investigation/dist/runtime/investigation-runner.js";
import { installMetering } from "../../packages/investigation/dist/runtime/dsh-metering.js";
import { MeteredProvider } from "../../packages/investigation/dist/runtime/metered-provider.js";
import { resolveBudgetScope } from "../../packages/investigation/dist/runtime/budget-scope.js";
import {
  ProvenanceReader,
  sessionEventReader,
} from "../../packages/investigation/dist/report/provenance.js";
import { demoRuntime } from "../../packages/investigation/dist/runtime/demo-config.js";
import { TaskBoard } from "../../packages/investigation/dist/tasks/board.js";
import { teamDispatchAllowed } from "../../packages/investigation/dist/team/dispatch.js";

export const name = "delegation-fixture";
export const inject = [
  "agents",
  "tools",
  "llm",
  "agentLoop",
  "sessionPersistence",
  "compaction",
  "systemPrompt",
];

function* toolCall(name, args, id) {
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
}

function* reportStream(report, unknown = false) {
  const text = JSON.stringify(report);
  yield { type: "block-start", index: 0, blockType: "text" };
  yield { type: "text-delta", index: 0, text };
  yield { type: "block-end", index: 0, block: { type: "text", text } };
  if (!unknown)
    yield { type: "usage", usage: { inputTokens: 10, outputTokens: 3 } };
  yield { type: "finish", reason: { kind: "stop" } };
}

function toolResult(options, id) {
  const result = options.messages.find(
    (message) => message.role === "tool" && message.toolCallId === id,
  );
  if (!result) return undefined;
  if (result.isError) return { error: true };
  return JSON.parse(
    result.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join(""),
  );
}

export function apply(ctx) {
  const pool = new Pool({
    connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
    options: "-c search_path=" + process.env.DELEGATION_SCHEMA + ",public",
  });
  const scenarioReady = readFile(process.env.DELEGATION_INPUT, "utf8").then(
    JSON.parse,
  );
  const fixture = { provider: "delegation-fixture", model: "fixture" };
  const store = new MaterialStore(pool);
  let runner;
  const trace = (value) =>
    appendFile(process.env.DELEGATION_TRACE, JSON.stringify(value) + "\n");
  let workers = 0;
  let scenario;
  class Adapter extends LlmAdapter {
    async resolveModel(provider, id) {
      return {
        provider,
        id,
        name: id,
        context: { contextWindow: 32000 },
        defaultMaxTokens: 2048,
      };
    }
    async *stream(options) {
      const marker = "INVESTIGATION_INPUT=";
      const prompt = options.messages
        .flatMap((m) => m.content ?? [])
        .find((b) => b.type === "text" && b.text.includes(marker)).text;
      const input = JSON.parse(
        prompt.slice(prompt.indexOf(marker) + marker.length),
      );
      await trace({
        sessionId: options.sessionId,
        input,
        tools: options.tools?.map((tool) => tool.name),
        delegation: toolResult(options, "delegate"),
        repeat: toolResult(options, "repeat"),
      });
      if (input.role) {
        if (scenario.mode === "cancelled") {
          workers++;
          if (workers === 2)
            void (async () => {
              await new TaskBoard(pool).cancel(input.id);
              // Only cancel the parent; its active tool must abort both children.
              await runner.cancelTask(input.id);
            })();
          await new Promise((_, reject) =>
            options.signal.addEventListener(
              "abort",
              () => reject(options.signal.reason),
              { once: true },
            ),
          ).catch(async (error) => {
            await trace({ aborted: options.sessionId });
            throw error;
          });
        }
        const material = input.materials[0];
        yield* reportStream(
          {
            facts: [
              {
                text:
                  input.role === "code"
                    ? "代码材料声明调用等待上限"
                    : "运行材料中记录请求失败",
                evidence: [
                  {
                    ...material.ref,
                    endLine:
                      scenario.mode === "invalid" && input.role === "log"
                        ? 999
                        : 1,
                  },
                ],
              },
            ],
            hypotheses: [],
            conflicts: [],
            missing:
              scenario.mode === "local-gap" && input.role === "code"
                ? ["代码材料未提供请求失败日志"]
                : [],
            nextChecks: [],
          },
          scenario.mode === "unknown" && input.role === "log",
        );
        return;
      }
      if (scenario.sourceId && !toolResult(options, "capture")) {
        yield* toolCall(
          "source_collect",
          {
            sourceId: scenario.sourceId,
            request: {
              kind: "mcp",
              tool: "read_events",
              arguments: { query: "r1" },
            },
          },
          "capture",
        );
        return;
      }
      const delegated = toolResult(options, "delegate");
      if (!delegated) {
        if (scenario.mode === "stale")
          await new TaskBoard(pool).reviseScope(input.id, {
            ...input.scope,
            revision: input.scope.revision + 1,
          });
        if (scenario.mode === "revoked")
          await pool.query(
            "UPDATE team_members SET role='viewer' WHERE project_id=$1",
            [input.scope.project],
          );
        yield* toolCall("investigation_delegate", {}, "delegate");
        return;
      }
      if (scenario.mode === "success" && !toolResult(options, "repeat")) {
        yield* toolCall("investigation_delegate", {}, "repeat");
        return;
      }
      if (scenario.mode === "finish-actor-revoked")
        await pool.query(
          "UPDATE team_members SET role='viewer' WHERE project_id=$1",
          [input.scope.project],
        );
      if (scenario.mode === "finish-incident-closed")
        await pool.query(
          "UPDATE incidents i SET status='closed' FROM incident_investigations r WHERE r.incident_id=i.id AND r.investigation_id=$1",
          [input.id],
        );
      if (scenario.mode === "finish-source-disabled")
        await pool.query("UPDATE data_sources SET enabled=false WHERE id=$1", [
          scenario.sourceId,
        ]);
      if (scenario.mode === "finish-source-revised")
        await pool.query(
          "UPDATE data_sources SET revision=revision+1 WHERE id=$1",
          [scenario.sourceId],
        );
      yield* reportStream({
        facts: (delegated.report?.facts ?? []).map(({ text, evidence }) => ({
          text: "主调查综合：" + text,
          evidence,
        })),
        hypotheses: [],
        conflicts: [],
        missing: ["local-gap", "invalid"].includes(scenario.mode)
          ? []
          : (delegated.report?.missing ?? ["协作工具未提供当前调查结果"]),
        nextChecks: [],
      });
    }
  }
  ctx.llm.registerAdapter([fixture.provider], new Adapter());
  const work = (async () => {
    scenario = await scenarioReady;
    const demo =
      scenario.mode === "demo" || scenario.mode === "demo-basis-fallback";
    runner = new DshInvestigationRunner(
      ctx,
      pool,
      store,
      demo ? demoRuntime.capabilities[0].selection : fixture,
    );
    installMetering(
      ctx,
      new MeteredProvider(
        new BudgetLedger(pool),
        demo
          ? demoRuntime.prices
          : {
              version: "delegation-fixture",
              environment: "test",
              currency: "CNY",
              unitScale: 6,
              source: "fixture",
              capturedAt: "2026-11-17T00:00:00Z",
              models: {
                "delegation-fixture:fixture": {
                  maxInputTokens: 32000,
                  maxOutputTokens: 2048,
                  inputRate: "1000000",
                  outputRate: "2000000",
                  cacheReadRate: "500000",
                  cacheWriteRate: "1000000",
                  reasoningIncludedInOutput: true,
                },
              },
            },
        async () => {
          throw Error("stream only");
        },
      ),
      async (id) => {
        const scope = await resolveBudgetScope(pool, id);
        return scope && (await teamDispatchAllowed(pool, scope.investigationId))
          ? scope
          : undefined;
      },
    );
    const service = new InvestigationService(pool, store, (input) =>
      runner.run({
        ...input,
        cooperationEnabled: scenario.mode !== "disabled",
        memoryEnabled: scenario.mode === "demo",
      }),
    );
    const result = await service.run(scenario.id);
    if (demo)
      result.provenance = await new ProvenanceReader(
        pool,
        sessionEventReader(ctx),
      ).read(result.id, result.scope.revision);
    await writeFile(process.env.DELEGATION_RESULT, JSON.stringify(result));
  })();
  void work.catch(async (error) =>
    writeFile(
      process.env.DELEGATION_RESULT,
      JSON.stringify({ error: String(error) }),
    ),
  );
  ctx.effect(() => async () => {
    if (scenario) await runner?.cancelInvestigation(scenario.id);
    await work.catch(() => {});
    await pool.end();
  });
}
