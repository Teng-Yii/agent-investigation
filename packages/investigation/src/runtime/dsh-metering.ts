import type { Context } from "@deepseek-ai/cordis";
import "@deepseek-ai/dsh-llm";
import { verifiedManagedChunks } from "../provider/managed-wire.js";
import { randomUUID } from "node:crypto";
import type { BudgetScope } from "../budget/types.js";
import type { MeteredProvider } from "./metered-provider.js";
export function installMetering(
  ctx: Context,
  service: MeteredProvider,
  resolveScope: (sessionId: string) => Promise<BudgetScope | undefined>,
): void {
  ctx.on("llm/stream", async function* (options, next) {
    if (!options.sessionId) throw new Error("Unbound model request refused");
    const scope = await resolveScope(options.sessionId);
    if (!scope) throw new Error("Unbound investigation budget");
    yield* service.streamMetered(
      {
        attemptId: randomUUID(),
        sessionId: options.sessionId,
        scope,
        kind: String(options.purpose ?? "").includes("compact")
          ? "compression"
          : "investigation",
        selection: {
          provider: options.provider,
          model: options.model,
          ...(options.reasoningEffort
            ? { effort: options.reasoningEffort }
            : {}),
        },
        messages: options.messages,
        maxOutputTokens: options.maxTokens ?? 0,
      },
      service.managedRoutes
        ? () => verifiedManagedChunks(options.provider, next)
        : next,
    );
  });
}
