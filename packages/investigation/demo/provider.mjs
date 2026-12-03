import { setTimeout as delay } from "node:timers/promises";
import { LlmAdapter } from "@deepseek-ai/dsh-llm";
import { isNonRuntimeSnapshot } from "../dist/materials/basis-label.js";
import { nativeTargetStep } from "./native-targets.mjs";
export const name = "local-demonstration-provider";
export const inject = ["llm"];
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
  yield { type: "usage", usage: { inputTokens: 100, outputTokens: 20 } };
  yield { type: "finish", reason: { kind: "tool-calls" } };
}
function toolResult(messages, id, allowError = false) {
  const message = messages.find(
    (m) => m.role === "tool" && m.toolCallId === id,
  );
  if (!message) return undefined;
  if (message.isError) {
    if (allowError) return { error: true };
    throw Error("Simulated tool failed: " + id);
  }
  return JSON.parse(
    message.content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join(""),
  );
}
function simulatedObservation(ref, text) {
  const literal = text.split("\n")[0].slice(0, 120);
  return {
    text:
      literal.length >= 8 && !/[“”]/u.test(literal)
        ? "模拟读取的材料原文为“" + literal + "”。"
        : "模拟调查读取了所引材料。",
    evidence: [{ ...ref, endLine: ref.startLine }],
  };
}
export class DemoAdapter extends LlmAdapter {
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
    const prompt = options.messages
      .flatMap((m) => m.content ?? [])
      .find(
        (b) => b.type === "text" && b.text.includes("INVESTIGATION_INPUT="),
      )?.text;
    const input = JSON.parse(
      prompt.slice(
        prompt.indexOf("INVESTIGATION_INPUT=") + "INVESTIGATION_INPUT=".length,
      ),
    );
    await delay(input.demoScenario === "slow" ? 8000 : 700, undefined, {
      signal: options.signal,
    });
    if (input.skill && !toolResult(options.messages, "demo-skill")) {
      yield* toolCall("skill_read", {}, "demo-skill");
      return;
    }
    const isPrimary = !input.role && !input.reviewTargets;
    if (isPrimary && input.memoryEnabled === true) {
      const recent = toolResult(options.messages, "demo-memory-recent", true);
      if (!recent) {
        yield* toolCall("memory_recent", {}, "demo-memory-recent");
        return;
      }
      const hit = Array.isArray(recent) ? recent[0] : undefined;
      if (hit && !toolResult(options.messages, "demo-memory-read", true)) {
        yield* toolCall(
          "memory_read",
          { id: hit.id, revision: hit.revision },
          "demo-memory-read",
        );
        return;
      }
      if (
        options.tools?.some((tool) => tool.name === "memory_global") &&
        !toolResult(options.messages, "demo-memory-global", true)
      ) {
        yield* toolCall("memory_global", {}, "demo-memory-global");
        return;
      }
      // History remains in the recorded tool receipts, outside current facts.
    }
    const native = isPrimary
      ? nativeTargetStep(input, options.messages)
      : { collected: [] };
    if (native.call) {
      yield* toolCall(native.call.name, native.call.args, native.call.id);
      return;
    }
    const allMaterials = [...input.materials];
    for (const m of native.collected)
      if (
        m.materialId &&
        !allMaterials.some((existing) => existing.id === m.materialId)
      )
        allMaterials.push({
          id: m.materialId,
          name: m.name,
          kind: m.kind,
          ref: m.ref,
          preview: m.preview,
          lineCount: m.lineCount,
        });
    const materials = allMaterials.filter((m) => !isNonRuntimeSnapshot(m));
    let delegated;
    if (
      isPrimary &&
      !native.failed &&
      input.cooperationEnabled &&
      materials.some((m) => m.kind === "code") &&
      materials.some((m) => m.kind !== "code")
    ) {
      delegated = toolResult(options.messages, "demo-delegate", true);
      if (!delegated) {
        yield* toolCall("investigation_delegate", {}, "demo-delegate");
        return;
      }
    }
    const combined = delegated?.report;
    let read = native.read;
    if (
      isPrimary &&
      !native.failed &&
      materials.length &&
      !combined?.facts.length &&
      !read
    ) {
      const listed = toolResult(options.messages, "demo-material-list");
      if (!listed) {
        yield* toolCall("material_list", {}, "demo-material-list");
        return;
      }
      read = toolResult(options.messages, "demo-material-read");
      if (!read) {
        const selected = listed.find((m) => m.id === materials.at(-1).id);
        if (!selected)
          throw Error("Selected material missing from tool result");
        yield* toolCall(
          "material_read",
          {
            materialId: selected.id,
            revision: selected.revision,
            hash: selected.hash,
            startLine: 1,
            endLine: Math.min(3, selected.lineCount),
          },
          "demo-material-read",
        );
        return;
      }
    }
    const facts = combined?.facts.length
      ? combined.facts.map(({ text, evidence }) => ({
          text: "模拟主调查汇总：" + text,
          evidence,
        }))
      : read
        ? [simulatedObservation(read.ref, read.text)]
        : materials.map((m) => simulatedObservation(m.ref, m.preview ?? ""));
    let text = JSON.stringify({
      facts,
      hypotheses: [],
      ...(input.reviewTargets
        ? {
            hypothesisReviews: input.reviewTargets.map((t) => {
              const m = input.materials.find(
                  (m) => m.id === t.evidence[0]?.materialId,
                ),
                quote = m?.preview?.split("\n")[0];
              return {
                targetId: t.id,
                verdict: quote ? "supported" : "unresolved",
                support: quote
                  ? [
                      {
                        ref: { ...m.ref, startLine: 1, endLine: 1 },
                        quote,
                        sourceKind: "observation",
                        reason:
                          "模拟引文用于核对候选涉及的材料内容，不代表真实因果证明。",
                      },
                    ]
                  : [],
                against: [],
                nextCheck: "模拟评议，仅验证交接与引用流程；真实结论仍需核实。",
              };
            }),
          }
        : {}),
      conflicts: [],
      missing: native.failed
        ? ["模拟目标读取未完成，请核对对象权限、范围和读取限制；未自动重试。"]
        : delegated
          ? [
              ...(combined?.missing ?? ["协作任务结果不可用"]),
              "模拟调查已记录协作与引用流程。真实故障原因仍需排查和证据核对。",
            ]
          : input.sourceIds?.length && !materials.length
            ? [
                "当前模拟读取未取得可核对现象的代码或运行快照，仓库目录与说明仅提供背景。请核对目标范围；SSH/MCP 的查询参数需明确提供，模拟流程不会自动猜测。",
              ]
            : !facts.length && !input.reviewTargets
              ? [
                  "可用于核对当前现象的材料不足，请补充代码、日志或其他运行快照。",
                ]
              : read && !input.notes?.length
                ? [
                    "\u6a21\u62df\u8c03\u67e5\uff1a\u8bf7\u8865\u5145\u8ba1\u65f6\u8bb0\u5f55\u4ee5\u6838\u5bf9\u8d85\u65f6\u539f\u56e0",
                  ]
                : [],
      nextChecks: [
        "核对连接池等待与查询执行耗时；真实原因需补充实际运行证据。",
      ],
    });
    if (input.reviewSources)
      text = JSON.stringify({
        reviews: input.reviewTargets.map((t) => {
          const source = input.reviewSources.find((s) =>
            t.evidence.some(
              (r) =>
                r.materialId === s.ref.materialId &&
                r.startLine <= s.ref.startLine &&
                r.endLine >= s.ref.endLine,
            ),
          );
          return {
            targetId: t.id,
            verdict: source ? "supported" : "unresolved",
            evidence: source
              ? [
                  {
                    sourceId: source.id,
                    relation: "supports",
                    reason: "合成观测用于验证引用交接，不代表真实根因。",
                  },
                ]
              : [],
            nextCheck: "核对更多独立证据",
          };
        }),
      });
    if (input.reviewContract === "compact-v2") {
      const legacy = JSON.parse(text);
      text = JSON.stringify({
        reviews: Object.fromEntries(
          legacy.reviews.map(({ targetId, ...review }) => [targetId, review]),
        ),
      });
    }
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "text-delta", index: 0, text };
    yield { type: "block-end", index: 0, block: { type: "text", text } };
    if (input.demoScenario !== "unknown")
      yield {
        type: "usage",
        usage: {
          inputTokens: Math.ceil(JSON.stringify(options.messages).length / 3),
          outputTokens: Math.ceil(text.length / 3),
        },
      };
    yield { type: "finish", reason: { kind: "stop" } };
  }
}
export function apply(ctx) {
  ctx.llm.registerAdapter(["local-demo"], new DemoAdapter());
}
