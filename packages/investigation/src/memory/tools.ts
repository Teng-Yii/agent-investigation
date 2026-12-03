import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import type { Scope } from "../investigation/types.js";
import type { ExperienceStore } from "./experience.js";
export function createMemoryTools(
  store: ExperienceStore,
  scope: Scope,
  consumed: (
    hits: { id: string; revision: number }[],
  ) => Promise<void> = async () => {},
): ToolDefinition[] {
  return [
    {
      name: "memory_search",
      description:
        "Search human-confirmed historical outcomes in the same project/environment, including other versions. Check applicability.version against currentVersion; requires_verification means cross-version compatibility is unknown. Historical experience and its evidence refs are leads, never proof of the current incident, even for the same version. This tool cannot confirm or edit memory.",
      parameters: {
        type: "object",
        properties: { query: { type: "string", minLength: 1, maxLength: 200 } },
        required: ["query"],
        additionalProperties: false,
      },
      output: {
        schema: {},
        render: (_args, value) => [
          { type: "text", text: JSON.stringify(value) },
        ],
      },
      async execute(args, exec) {
        if (exec.signal.aborted) throw new Error("Cancelled");
        const query = (args as { query?: unknown })?.query;
        if (typeof query !== "string") throw new Error("Invalid memory query");
        const hits = await store.searchExperience(scope, query);
        await consumed(hits);
        return hits.map((hit) => ({ ...hit, scope: "project" }));
      },
    },
    {
      name: "memory_read",
      description:
        "Read one confirmed historical outcome after search or recent discovery, pinned to its revision. Check original/current versions and compatibility in applicability. Returned historical evidence refs are not current material evidence and cannot prove the current incident.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string" },
          revision: { type: "integer", minimum: 1 },
          offset: { type: "integer", minimum: 0 },
        },
        required: ["id", "revision"],
        additionalProperties: false,
      },
      output: {
        schema: {},
        render: (_args, value) => [
          { type: "text", text: JSON.stringify(value) },
        ],
      },
      async execute(args, exec) {
        if (exec.signal.aborted) throw new Error("Cancelled");
        const a = args as { id: string; revision: number; offset?: number };
        const hit = await store.readExperience(
          scope,
          a.id,
          a.revision,
          a.offset ?? 0,
        );
        await consumed([hit]);
        return { ...hit, scope: "project" };
      },
    },
    {
      name: "memory_recent",
      description:
        "Discover at most five most recently confirmed historical outcomes in the same project/environment, including other versions, without a keyword query. Results are chronological candidates; relevance is not evaluated. Use when search wording may differ or to inspect recent history, then read selected id/revision with memory_read. Check applicability before using a lead; neither recency nor a matching version proves relevance or the current incident. This tool cannot confirm or edit memory.",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      output: {
        schema: {},
        render: (_args, value) => [
          { type: "text", text: JSON.stringify(value) },
        ],
      },
      async execute(_args, exec) {
        if (exec.signal.aborted) throw new Error("Cancelled");
        const hits = await store.recentExperience(scope);
        await consumed(hits);
        return hits.map((hit) => ({ ...hit, scope: "project" }));
      },
    },
  ];
}
