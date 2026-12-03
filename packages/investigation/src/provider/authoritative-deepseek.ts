import type { Context } from "@deepseek-ai/cordis";
import {
  apply as applyOfficial,
  type Config,
} from "@deepseek-ai/dsh-llm-deepseek-api-key";
import { authoritativeMessagesFetch } from "./messages-usage.js";

export { Config, inject, name } from "@deepseek-ai/dsh-llm-deepseek-api-key";

/** Preserve official auth/catalog/retry behavior, adding the missing usage contract. */
export function apply(ctx: Context, config: Config): void {
  const previous = globalThis.fetch;
  const guarded = authoritativeMessagesFetch(previous);
  globalThis.fetch = guarded;
  ctx.effect(() => () => {
    // A coexisting proxy may own the current fetch; never tear down its wrapper.
    if (globalThis.fetch === guarded) globalThis.fetch = previous;
  });
  applyOfficial(ctx, config);
}
