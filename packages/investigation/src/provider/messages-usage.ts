import { LlmError } from "@deepseek-ai/dsh-llm";
import { createParser } from "eventsource-parser";

function malformed(): never {
  throw new LlmError(
    "DeepSeek Messages missing authoritative terminal usage",
    "MALFORMED_RESPONSE",
  );
}
function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function count(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Validate the raw stream before the locked adapter can default missing usage to zero.
 * Bytes, heartbeat comments, backpressure and cancellation remain streaming. Never infer
 * charges from generated text. The adapter still owns content/protocol translation.
 */
export function authoritativeMessagesBody(
  body: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  let inputKnown = false;
  let finalKnown = false;
  const decoder = new TextDecoder();
  const parser = createParser({
    onEvent(frame) {
      let event: Record<string, unknown>;
      try {
        event = record(JSON.parse(frame.data));
      } catch {
        return malformed();
      }
      if (event.type === "message_start") {
        inputKnown = count(record(record(event.message).usage).input_tokens);
        if (!inputKnown) malformed();
      } else if (event.type === "message_delta") {
        // A later partial delta must not overwrite a previously validated final value.
        if (finalKnown) malformed();
        if (record(event.delta).stop_reason != null) {
          finalKnown = count(record(event.usage).output_tokens);
          if (!finalKnown) malformed();
        }
      } else if (
        event.type === "message_stop" &&
        (!inputKnown || !finalKnown)
      ) {
        malformed();
      }
    },
  });
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        // Validate before forwarding the bytes that complete a terminal SSE frame.
        parser.feed(decoder.decode(chunk, { stream: true }));
        controller.enqueue(chunk);
      },
      flush() {
        parser.feed(decoder.decode());
      },
    }),
  );
}

/** The official adapter has no fetch injection point. Wrap only its Messages requests;
 * matching its request marker also covers billion-context's loopback proxy URL rewrite.
 * Discovery, files, web fetches and non-success responses are passed through unchanged.
 */
export function authoritativeMessagesFetch(
  transport: typeof fetch,
): typeof fetch {
  return async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const headers = new Headers(init?.headers ?? request?.headers);
    const method = init?.method ?? request?.method ?? "GET";
    const url = new URL(request?.url ?? String(input));
    const messages =
      method.toUpperCase() === "POST" &&
      url.pathname.endsWith("/messages") &&
      headers.has("x-deepseek-harness-user-id");
    const response = await transport(input, init);
    if (!messages || !response.ok || !response.body) return response;
    return new Response(authoritativeMessagesBody(response.body), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}
