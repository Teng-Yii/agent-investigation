import { restorePageArgs, restoreFilePage } from "./restore-page.js";
import { setTimeout as delay } from "node:timers/promises";
import type { Context } from "@deepseek-ai/cordis";
import "@deepseek-ai/dsh-tools";
import "@deepseek-ai/dsh-compaction";
import type { ContextPolicy } from "./policy.js";
export const pinnedBillionEnvironment = {
  ACP_AUTO_UPDATE: "0",
  BILI_ADVISORY_CHECK: "0",
  BILI_SQLITE_AUTO_DOWNLOAD: "0",
  BILI_REPLAY_RETRY_MAX: "1",
  BILI_NATIVE_ATTACH_EXTERNAL: "0",
  BILI_NATIVE_ATTACH_POLICY: "own-lane",
};
export function billionConfiguration(
  modelContextLimit: number,
  thresholdPercent = 75,
) {
  if (!Number.isSafeInteger(modelContextLimit) || modelContextLimit <= 7048)
    throw new Error(
      "Context window cannot fit retained context and output allowance",
    );
  if (
    !Number.isInteger(thresholdPercent) ||
    thresholdPercent < 20 ||
    thresholdPercent > 75 ||
    (modelContextLimit * thresholdPercent) / 100 < 7048
  )
    throw Error("Invalid compression experiment threshold");
  return {
    autoUpdate: false,
    compress: {
      modelContextLimit,
      maxContextLimit: `${thresholdPercent}%`,
      emergencyThresholdPercent: "95%",
      preserveRecentMessages: 3,
      preserveRecentTokens: 5000,
      externalSummary: { enabled: false },
    },
  };
}
export function assertContextMode(
  ctx: Context,
  mode: ContextPolicy["mode"],
): void {
  const config = (
    ctx.compaction as typeof ctx.compaction & { config?: { auto?: boolean } }
  ).config;
  if (config?.auto !== (mode === "native"))
    throw new Error("Context mode and active compactor configuration disagree");
  if (
    mode === "billion" &&
    ["compress", "decompress", "search_context"].some(
      (name) => !ctx.tools.get(name),
    )
  )
    throw new Error("Billion-context tools are not ready");
}
/** Preserve upstream compression; expose bounded pages for large text restores. */
export function installBillionAdapter(ctx: Context): void {
  const original = ctx.tools.get("decompress");
  if (!original) throw new Error("Billion-context restore tool unavailable");
  const parameters = structuredClone(original.parameters) as {
    properties?: Record<string, unknown>;
    additionalProperties?: boolean;
  };
  if (parameters.properties) {
    delete parameters.properties.toFile;
    delete parameters.properties.imageRef;
    parameters.properties.offset = {
      type: "integer",
      minimum: 0,
      description: "UTF-16 offset; use nextOffset from prior page",
    };
    parameters.properties.maxChars = {
      type: "integer",
      minimum: 1,
      maximum: 12000,
      default: 8000,
    };
    parameters.properties.expectedHash = {
      type: "string",
      description: "Required for continuation: sha256 from prior page",
    };
  }
  parameters.additionalProperties = false;
  ctx.tools.register({
    ...original,
    parameters,
    description:
      "Restore compressed history inline. Large results are bounded JSON pages; continue with the same blockId/full, nextOffset as offset and sha256 as expectedHash until complete=true. File/image export is forbidden. A page is not the whole block.",
    async execute(args, exec) {
      if (args && typeof args === "object" && "toFile" in args)
        throw new Error("File export is not permitted");
      if (!args || typeof args !== "object" || "imageRef" in args)
        throw Error("Only text block restores are supported");
      const page = restorePageArgs(args as Record<string, unknown>);
      const { offset, maxChars, expectedHash, ...upstream } = args as Record<
        string,
        unknown
      >;
      const startedAt = Date.now();
      const result = await original.execute(upstream, exec);
      if (
        typeof result === "string" &&
        /^\[Block[^\n]*\]\nContent \(\d+ chars\) written to:/.test(result)
      )
        return restoreFilePage(
          result,
          args as Record<string, unknown>,
          startedAt,
        );
      if (page.offset > 0)
        throw Error("Continuation requires a large-block restore receipt");
      return result;
    },
  });
}

export async function ensureContextReady(
  ctx: Context,
  mode: ContextPolicy["mode"],
  timeoutMs = 8000,
): Promise<void> {
  const config = (
    ctx.compaction as typeof ctx.compaction & { config?: { auto?: boolean } }
  ).config;
  if (config?.auto !== (mode === "native"))
    throw new Error("Context mode and active compactor configuration disagree");
  if (mode === "native") return;
  const deadline = Date.now() + timeoutMs;
  while (
    ["compress", "decompress", "search_context"].some(
      (name) => !ctx.tools.get(name),
    )
  ) {
    if (Date.now() >= deadline)
      throw new Error("Billion-context tools are not ready");
    await delay(20);
  }
  assertContextMode(ctx, mode);
}
