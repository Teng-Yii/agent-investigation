import { LlmError, type TokenUsage } from "@deepseek-ai/dsh-llm";
import { createParser } from "eventsource-parser";
import type { ManagedProtocol } from "./catalog.js";
import type { ModelPrice } from "../budget/pricing.js";

type Format = Exclude<ManagedProtocol, "claude-code">;
const malformed = (): never => {
  throw new LlmError("模型未返回可核对的完整用量", "MALFORMED_RESPONSE");
};
const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
function pricedDifferently(
  price: ModelPrice | undefined,
  key: "cacheReadRate" | "cacheWriteRate",
) {
  return (
    price &&
    [price, ...(price.inputTiers ?? [])].some((t) => t[key] !== t.inputRate)
  );
}
function count(v: unknown): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0)
    return malformed();
  return v;
}
function openAIUsage(
  format: Format,
  raw: unknown,
  price?: ModelPrice,
): TokenUsage {
  const u = record(raw),
    chat = format === "chat-completions";
  const total = count(chat ? u.prompt_tokens : u.input_tokens);
  const details = record(
    chat ? u.prompt_tokens_details : u.input_tokens_details,
  );
  const cacheRead =
    details.cached_tokens ??
    (chat ? (u.prompt_cache_hit_tokens ?? u.cached_tokens) : undefined);
  if (pricedDifferently(price, "cacheReadRate") && cacheRead == null)
    malformed();
  const read = count(cacheRead ?? 0);
  const cacheWrite = details.cache_write_tokens ?? u.cache_write_tokens;
  if (pricedDifferently(price, "cacheWriteRate") && cacheWrite == null)
    malformed();
  const write = count(cacheWrite ?? 0);
  const output = count(chat ? u.completion_tokens : u.output_tokens);
  const rawReasoning = record(
    chat ? u.completion_tokens_details : u.output_tokens_details,
  ).reasoning_tokens;
  const reasoning = rawReasoning == null ? undefined : count(rawReasoning);
  if (
    read + write > total ||
    (reasoning ?? 0) > output ||
    (u.total_tokens != null && count(u.total_tokens) !== total + output)
  )
    malformed();
  return {
    inputTokens: total - read - write,
    outputTokens: output,
    ...(cacheRead != null ? { cacheReadTokens: read } : {}),
    ...(cacheWrite != null ? { cacheWriteTokens: write } : {}),
    ...(reasoning === undefined ? {} : { reasoningTokens: reasoning }),
  };
}

/** Inspect the original wire events: the downstream SDK defaults absent usage to zero. */
export function authoritativeStream(
  body: ReadableStream<Uint8Array>,
  format: Format,
  received?: (usage: TokenUsage) => void,
  price?: ModelPrice,
) {
  let usage: (TokenUsage & { cacheWrite1hTokens?: number }) | undefined,
    finished = false,
    stopReason = false;
  const decoder = new TextDecoder();
  const parser = createParser({
    maxBufferSize: 8 * 1024 * 1024,
    onError(e) {
      if (e.type === "max-buffer-size-exceeded") malformed();
    },
    onEvent({ data }) {
      if (finished) return;
      if (data === "[DONE]") {
        if (format !== "chat-completions" || !stopReason || !usage) malformed();
        finished = true;
      } else {
        let event: Record<string, unknown>;
        try {
          event = record(JSON.parse(data));
        } catch {
          return malformed();
        }
        if (event.type === "error" || event.type === "response.failed")
          malformed();
        if (format === "chat-completions") {
          if (event.error) malformed();
          const choice = record(
            Array.isArray(event.choices) ? event.choices[0] : undefined,
          );
          if (choice.finish_reason != null) stopReason = true;
          const raw = event.usage ?? choice.usage;
          if (raw != null) usage = openAIUsage(format, raw, price);
        } else if (format === "openai-responses") {
          if (
            event.type === "response.completed" ||
            event.type === "response.incomplete"
          ) {
            usage = openAIUsage(format, record(event.response).usage, price);
            finished = true;
          }
        } else {
          if (event.type === "message_start") {
            const u = record(record(event.message).usage);
            if (usage) malformed();
            usage = {
              inputTokens: count(u.input_tokens),
              outputTokens: 0,
              ...(u.cache_read_input_tokens == null
                ? {}
                : { cacheReadTokens: count(u.cache_read_input_tokens) }),
              ...(u.cache_creation_input_tokens == null
                ? {}
                : { cacheWriteTokens: count(u.cache_creation_input_tokens) }),
            };
            if (record(u.cache_creation).ephemeral_1h_input_tokens != null)
              usage.cacheWrite1hTokens = count(
                record(u.cache_creation).ephemeral_1h_input_tokens,
              );
          } else if (
            event.type === "message_delta" &&
            record(event.delta).stop_reason != null
          ) {
            if (!usage || stopReason) return malformed();
            const u = record(event.usage);
            if (u.input_tokens != null)
              usage.inputTokens = count(u.input_tokens);
            if (u.cache_read_input_tokens != null)
              usage.cacheReadTokens = count(u.cache_read_input_tokens);
            if (u.cache_creation_input_tokens != null)
              usage.cacheWriteTokens = count(u.cache_creation_input_tokens);
            if (record(u.cache_creation).ephemeral_1h_input_tokens != null)
              usage.cacheWrite1hTokens = count(
                record(u.cache_creation).ephemeral_1h_input_tokens,
              );
            if ((usage.cacheWrite1hTokens ?? 0) > (usage.cacheWriteTokens ?? 0))
              malformed();
            usage.outputTokens = count(u.output_tokens);
            stopReason = true;
          } else if (event.type === "message_stop") {
            if (
              !usage ||
              !stopReason ||
              (pricedDifferently(price, "cacheReadRate") &&
                usage.cacheReadTokens === undefined) ||
              (pricedDifferently(price, "cacheWriteRate") &&
                usage.cacheWriteTokens === undefined)
            )
              malformed();
            finished = true;
          }
        }
      }
      if (finished && usage) received?.(usage);
    },
  });
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        parser.feed(decoder.decode(chunk, { stream: true }));
        controller.enqueue(chunk);
      },
      flush() {
        parser.feed(decoder.decode());
        if (!finished) malformed();
      },
    }),
  );
}
