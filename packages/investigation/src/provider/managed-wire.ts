import { AsyncLocalStorage } from "node:async_hooks";
import type { StreamChunk, TokenUsage } from "@deepseek-ai/dsh-llm";
import { LlmError } from "@deepseek-ai/dsh-llm";
import { authoritativeStream } from "./managed-usage.js";
import { routeSelection, type ManagedRoute } from "./catalog.js";

const scope = new AsyncLocalStorage<{
  provider: string;
  usage?: TokenUsage;
  dispatched: boolean;
}>();
export const routeHeader = "x-investigation-provider-route";

export function recordManagedUsage(provider: string, usage: TokenUsage) {
  const current = scope.getStore();
  if (current?.provider === provider) current.usage = usage;
}
/** A loopback relay captures this permit before leaving the metered async context. */
export function managedDispatch(provider: string) {
  const state = scope.getStore();
  if (!state || state.provider !== provider)
    throw new LlmError("模型请求未绑定预算预留", "INVALID_REQUEST");
  return () => {
    if (state.dispatched)
      throw new LlmError("本次模型请求已派发", "INVALID_REQUEST");
    state.dispatched = true;
  };
}
export async function* verifiedManagedChunks(
  provider: string,
  next: () => AsyncIterable<StreamChunk>,
) {
  if (!provider.startsWith("investigation-")) {
    yield* next();
    return;
  }
  const state: { provider: string; usage?: TokenUsage; dispatched: boolean } = {
    provider,
    dispatched: false,
  };
  const it = scope.run(state, () => next()[Symbol.asyncIterator]());
  try {
    while (true) {
      const step = await scope.run(state, () => it.next());
      if (step.done) return;
      if (step.value.type === "usage") {
        // pi-ai emits zero-filled usage even immediately before an error finish.
        // Let that finish carry its failure; never settle the invented counters.
        if (state.usage) yield { type: "usage", usage: state.usage } as const;
      } else {
        if (
          step.value.type === "finish" &&
          !state.usage &&
          !["error", "aborted"].includes(step.value.reason.kind)
        )
          throw new LlmError("未取得模型原始用量", "MALFORMED_RESPONSE");
        yield step.value;
      }
    }
  } finally {
    await scope.run(state, () => it.return?.());
  }
}

export function endpoint(route: ManagedRoute) {
  const tail =
    route.protocol === "chat-completions"
      ? "/chat/completions"
      : route.protocol === "openai-responses"
        ? "/responses"
        : "/v1/messages";
  return route.baseUrl + tail;
}
export function managedFetch(
  routes: ManagedRoute[],
  transport: typeof fetch,
): typeof fetch {
  const byId = new Map(routes.map((r) => [routeSelection(r).provider, r]));
  return async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const headers = new Headers(init?.headers ?? request?.headers),
      tag = headers.get(routeHeader);
    if (!tag) return transport(input, init);
    if (!byId.has(tag))
      throw new LlmError("未知调查模型路线", "INVALID_REQUEST");
    const route = byId.get(tag)!;
    const url = new URL(request?.url ?? String(input)),
      expected = new URL(endpoint(route));
    if (
      route.protocol === "claude-code" ||
      url.origin !== expected.origin ||
      url.pathname !== expected.pathname ||
      (init?.method ?? request?.method ?? "GET").toUpperCase() !== "POST"
    )
      throw new LlmError("模型地址与已配置路线不符", "INVALID_REQUEST");
    const active = scope.getStore();
    managedDispatch(tag)();
    headers.delete(routeHeader);
    const res = await transport(input, { ...init, headers, redirect: "error" });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return Response.json(
        { error: { message: "模型供应商拒绝请求", type: "provider_error" } },
        { status: res.status },
      );
    }
    if (
      !res.body ||
      !res.headers.get("content-type")?.includes("text/event-stream")
    )
      throw new LlmError("模型未返回 SSE 流", "MALFORMED_RESPONSE");
    // Capture this request's receipt even when an SDK drains its stream off-context.
    const body = authoritativeStream(
      res.body,
      route.protocol,
      (usage) => {
        if (active) active.usage = usage;
      },
      route.price,
    );
    return new Response(body, { status: res.status, headers: res.headers });
  };
}
