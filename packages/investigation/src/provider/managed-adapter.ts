import type { Context } from "@deepseek-ai/cordis";
import "@deepseek-ai/dsh-llm";
import {
  apply as mountPi,
  Config as piConfig,
} from "@deepseek-ai/dsh-llm-pi-ai";
import { managedFetch, routeHeader } from "./managed-wire.js";
import { parseManagedCatalog, routeSelection } from "./catalog.js";
import { ClaudeCodeAdapter } from "./managed-claude-code.js";

export const name = "investigation-managed-models";
export const inject = ["llm"];
export function apply(ctx: Context, config: unknown) {
  const catalog = parseManagedCatalog(config);
  const providers = Object.fromEntries(
    catalog.routes
      .filter((r) => r.protocol !== "claude-code")
      .map((r) => {
        const { provider } = routeSelection(r);
        return [
          provider,
          {
            displayName: r.label,
            api:
              r.protocol === "chat-completions"
                ? "openai-completions"
                : r.protocol,
            baseURL: r.baseUrl,
            apiKeyEnv: r.credentialEnv,
            headers: { [routeHeader]: provider },
            models: [
              {
                id: r.model,
                name: r.label,
                contextWindow: r.price.maxInputTokens,
                maxTokens: Math.min(2048, r.price.maxOutputTokens),
                input: ["text" as const],
              },
            ],
            retryPolicy: { mode: "normal" as const, maxRetries: 0 },
            cacheRetention: "none" as const,
            transport: "sse" as const,
            ...(r.protocol === "chat-completions"
              ? {
                  compat: {
                    supportsUsageInStreaming: true,
                    maxTokensField: "max_tokens" as const,
                    ...(r.vendor === "qwen"
                      ? { thinkingFormat: "qwen" as const }
                      : {}),
                  },
                }
              : {}),
          },
        ];
      }),
  );
  const previous = globalThis.fetch;
  const guarded = managedFetch(catalog.routes, previous);
  globalThis.fetch = guarded;
  ctx.effect(() => () => {
    if (globalThis.fetch === guarded) globalThis.fetch = previous;
  });
  if (Object.keys(providers).length) mountPi(ctx, piConfig({ providers }));
  for (const route of catalog.routes) {
    if (route.protocol === "claude-code")
      ctx.llm.registerAdapter(
        [routeSelection(route).provider],
        new ClaudeCodeAdapter(route),
      );
  }
}
