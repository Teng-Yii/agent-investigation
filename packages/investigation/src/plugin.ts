import type { Context } from "@deepseek-ai/cordis";
import "@deepseek-ai/dsh-agent";
import "@deepseek-ai/dsh-tools";
import "@deepseek-ai/dsh-compaction";
import { setTimeout as delay } from "node:timers/promises";
export const name = "investigation-readiness";
export const inject = ["tools", "agents", "compaction"];
export interface Config {
  contextMode?: "native" | "billion";
  readinessTimeoutMs?: number;
}
export function apply(ctx: Context, config: Config = {}): void {
  const timeout = config.readinessTimeoutMs ?? 8000;
  if (!Number.isFinite(timeout) || timeout <= 0)
    throw new Error("Invalid readiness timeout");
  ctx.on("agent/created", async () => {
    if (config.contextMode !== "billion") return;
    const compaction = ctx.compaction as typeof ctx.compaction & {
      config?: { auto?: boolean };
    };
    if (compaction.config?.auto !== false)
      throw new Error(
        "Native auto-compaction must be disabled in billion mode",
      );
    const deadline = Date.now() + timeout;
    while (!ctx.tools.get("compress")) {
      if (Date.now() >= deadline)
        throw new Error("Context plugin not ready; refusing model work");
      await delay(Math.min(20, Math.max(1, deadline - Date.now())));
    }
  });
}
