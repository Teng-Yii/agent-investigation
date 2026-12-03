import { LlmAdapter } from "@deepseek-ai/dsh-llm";
import { appendFileSync } from "node:fs";
export const name = "investigation-fake-provider";
export const inject = ["llm"];
const unsafeSent = new Set();
const memorySent = new Set();
const skillSent = new Set();
const presentationSent = new Set();
class FakeAdapter extends LlmAdapter {
  async resolveModel(provider, id) {
    return {
      provider,
      id,
      name: id,
      context: { contextWindow: 100000 },
      defaultMaxTokens: 100,
    };
  }
  async *stream(options) {
    appendFileSync(
      process.env.INVESTIGATION_TEST_TRACE,
      JSON.stringify({
        model: options.model,
        messages: options.messages,
        sessionId: options.sessionId,
        tools: (options.tools ?? []).map((t) => t.name),
        purpose: options.purpose ?? null,
      }) + "\n",
    );
    if (
      process.env.INVESTIGATION_FAKE_UNSAFE === "1" &&
      !unsafeSent.has(options.sessionId)
    ) {
      unsafeSent.add(options.sessionId);
      yield { type: "block-start", index: 0, blockType: "tool-call" };
      yield {
        type: "tool-call-delta",
        index: 0,
        id: "fixture-unsafe-call",
        name: process.env.INVESTIGATION_UNSAFE_TOOL_NAME ?? "dangerous_fixture",
        argumentsDelta: process.env.INVESTIGATION_UNSAFE_ARGS ?? "{}",
      };
      yield {
        type: "block-end",
        index: 0,
        block: {
          type: "tool-call",
          id: "fixture-unsafe-call",
          name:
            process.env.INVESTIGATION_UNSAFE_TOOL_NAME ?? "dangerous_fixture",
          arguments: process.env.INVESTIGATION_UNSAFE_ARGS ?? "{}",
        },
      };
      yield { type: "usage", usage: { inputTokens: 10, outputTokens: 3 } };
      yield { type: "finish", reason: { kind: "tool-calls" } };
      return;
    }
    if (
      process.env.INVESTIGATION_FAKE_MEMORY_SEARCH === "1" &&
      !memorySent.has(options.sessionId)
    ) {
      memorySent.add(options.sessionId);
      yield { type: "block-start", index: 0, blockType: "tool-call" };
      yield {
        type: "tool-call-delta",
        index: 0,
        id: "fixture-memory-call",
        name: "memory_search",
        argumentsDelta: '{"query":"fixture knowledge"}',
      };
      yield {
        type: "block-end",
        index: 0,
        block: {
          type: "tool-call",
          id: "fixture-memory-call",
          name: "memory_search",
          arguments: '{"query":"fixture knowledge"}',
        },
      };
      yield { type: "usage", usage: { inputTokens: 10, outputTokens: 3 } };
      yield { type: "finish", reason: { kind: "tool-calls" } };
      return;
    }
    if (
      process.env.INVESTIGATION_FAKE_SKILL === "1" &&
      !skillSent.has(options.sessionId)
    ) {
      skillSent.add(options.sessionId);
      yield { type: "block-start", index: 0, blockType: "tool-call" };
      yield {
        type: "tool-call-delta",
        index: 0,
        id: "skill-call",
        name: "skill_read",
        argumentsDelta: "{}",
      };
      yield {
        type: "block-end",
        index: 0,
        block: {
          type: "tool-call",
          id: "skill-call",
          name: "skill_read",
          arguments: "{}",
        },
      };
      yield { type: "usage", usage: { inputTokens: 10, outputTokens: 3 } };
      yield { type: "finish", reason: { kind: "tool-calls" } };
      return;
    }
    let text = "fixture-complete";
    if (process.env.INVESTIGATION_FAKE_REPORT === "1") {
      try {
        const prompt =
          options.messages
            .flatMap((m) => m.content ?? [])
            .find(
              (b) =>
                b.type === "text" && b.text.includes("INVESTIGATION_INPUT="),
            )?.text ?? "";
        const tag = "INVESTIGATION_INPUT=";
        const input = JSON.parse(
          prompt.slice(prompt.indexOf(tag) + tag.length),
        );
        text = JSON.stringify({
          ...(input.reviewTargets
            ? {
                hypothesisReviews: input.reviewTargets.map((target) => ({
                  targetId: target.id,
                  verdict: "supported",
                  support: target.evidence.map((ref) => ({
                    ref,
                    sourceKind: "observation",
                    reason:
                      "该合成材料记录了候选涉及的现象，关系仍需人工核实。",
                    quote: input.materials
                      .find((m) => m.id === ref.materialId)
                      .preview.split("\n")
                      .slice(ref.startLine - 1, ref.endLine)
                      .join("\n"),
                  })),
                  against: [],
                  nextCheck: "核对连接等待",
                })),
              }
            : {}),
          facts: [
            {
              text: "观察到超时",
              evidence: [
                { ...input.materials[0].ref, startLine: 1, endLine: 1 },
              ],
            },
          ],
          hypotheses: [],
          conflicts:
            process.env.INVESTIGATION_REPORT_SIGNAL === "conflict" &&
            options.model === "fixture"
              ? ["来源之间存在冲突"]
              : [],
          missing:
            process.env.INVESTIGATION_REPORT_SIGNAL === "missing"
              ? ["缺少实际执行计划"]
              : [],
          nextChecks: ["核对连接等待"],
        });
        const workerError = process.env.INVESTIGATION_WORKER_ERROR;
        if (workerError === "configuration" && input.role === "code") {
          const report = JSON.parse(text);
          report.hypotheses = [
            {
              text: presentationSent.has(options.sessionId)
                ? "若实际生效值仍为20，则只能否定下调配置已生效的解释，不能据此排除连接池等待。"
                : "若实际生效值仍为20，则连接池等待假设的前提不成立。",
              evidence: report.facts[0].evidence,
            },
          ];
          text = JSON.stringify(report);
          presentationSent.add(options.sessionId);
        }
        if (
          workerError &&
          input.role === "code" &&
          (!presentationSent.has(options.sessionId) ||
            workerError === "language-always")
        ) {
          const bad = JSON.parse(text);
          if (workerError === "self-review") bad.hypothesisReviews = [];
          else
            bad.conflicts = ["注释称“database may be slow”，但缺少计时验证。"];
          text = JSON.stringify(bad);
          presentationSent.add(options.sessionId);
        }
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
              const premise =
                t.kind === "hypothesis" && source?.materialKind === "code";
              return {
                targetId: t.id,
                verdict: source && !premise ? "supported" : "unresolved",
                evidence: source
                  ? [
                      {
                        sourceId: source.id,
                        relation: premise ? "premise" : "supports",
                        reason: "合成观测用于核对候选涉及的现象。",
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
              legacy.reviews.map(({ targetId, ...review }) => [
                targetId,
                review,
              ]),
            ),
          });
        }
      } catch (error) {
        console.error("fixture generation error", String(error));
        throw error;
      }
    }
    if (
      process.env.INVESTIGATION_BAD_FORMAT === "all" ||
      (process.env.INVESTIGATION_BAD_FORMAT === "first" &&
        options.model === "fixture")
    )
      text = "malformed fixture report";
    if (
      process.env.INVESTIGATION_BAD_KEYED_JSON === "1" &&
      text.includes('"reviews":{') &&
      !presentationSent.has(options.sessionId)
    ) {
      text = text.replace(/},"h_/, '},{"h_');
      presentationSent.add(options.sessionId);
    }
    const badPresentation = process.env.INVESTIGATION_BAD_PRESENTATION;
    if (
      badPresentation &&
      (!presentationSent.has(options.sessionId) || badPresentation === "always")
    ) {
      const r = JSON.parse(text);
      r.facts[0].text =
        badPresentation === "scope"
          ? "当前环境为 fixture。"
          : "The observed request was slower than expected.";
      text = JSON.stringify(r);
      presentationSent.add(options.sessionId);
    }
    if (process.env.INVESTIGATION_FENCED_REPORT === "1")
      text = "```json\n" + text + "\n```";
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "text-delta", index: 0, text };
    if (process.env.INVESTIGATION_FAKE_DELAY_MS) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(
          resolve,
          Number(process.env.INVESTIGATION_FAKE_DELAY_MS),
        );
        options.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new Error("fixture aborted"));
          },
          { once: true },
        );
      });
    }
    yield { type: "block-end", index: 0, block: { type: "text", text } };
    yield { type: "usage", usage: { inputTokens: 10, outputTokens: 3 } };
    yield { type: "finish", reason: { kind: "stop" } };
  }
}
export function apply(ctx) {
  ctx.llm.registerAdapter(["investigation-fake"], new FakeAdapter());
}
