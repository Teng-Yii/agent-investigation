import type { Context } from "@deepseek-ai/cordis";
import "@deepseek-ai/dsh-tools";
export const contextToolNames = [
  "compress",
  "decompress",
  "search_context",
  "acp_status",
  "acp_cache",
  "acp_retrieve",
] as const;
const allowed = new Set<string>([
  ...contextToolNames,
  "investigation_delegate",
  "source_list",
  "source_inspect",
  "source_collect",
  "material_list",
  "material_search",
  "material_read",
  "memory_search",
  "memory_recent",
  "memory_global",
  "memory_read",
  "skill_read",
]);
export function applyInvestigationToolPolicy(ctx: Context): void {
  ctx.tools.guard((exec) => {
    if (!allowed.has(exec.name))
      return "Read-only investigation tool policy denied this capability";
    if (
      exec.arguments &&
      typeof exec.arguments === "object" &&
      "toFile" in exec.arguments
    )
      return "File export is not permitted in read-only investigations";
    return undefined;
  });
}

export function restrictInvestigationGlobals(ctx: Context): void {
  ctx.tools.restrict({
    allow: contextToolNames.filter((name) => ctx.tools.get(name) !== undefined),
  });
}
