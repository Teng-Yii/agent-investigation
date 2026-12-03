import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import type { MaterialStore } from "./store.js";
import type { EvidenceRef } from "../investigation/types.js";
export function createMaterialTools(
  store: MaterialStore,
  allowedIds: string[] | (() => string[]),
): ToolDefinition[] {
  const allowed = () =>
    new Set(typeof allowedIds === "function" ? allowedIds() : allowedIds);
  const output: ToolDefinition["output"] = {
    schema: {},
    render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }],
  };
  return [
    {
      name: "material_list",
      description: "List only materials selected for this investigation.",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      output,
      async execute(_args, exec) {
        if (exec.signal.aborted) throw new Error("Cancelled");
        return Promise.all(
          [...allowed()].map(async (id) => {
            const m = await store.get(id);
            return {
              id: m.id,
              name: m.name,
              revision: m.revision,
              hash: m.hash,
              lineCount: m.content.split("\n").length,
            };
          }),
        );
      },
    },
    {
      name: "material_search",
      description:
        "Literal text search in selected redacted materials; returns at most 20 matches.",
      parameters: {
        type: "object",
        properties: { query: { type: "string", minLength: 1, maxLength: 200 } },
        required: ["query"],
        additionalProperties: false,
      },
      output,
      async execute(args, exec) {
        const query = (args as { query?: unknown })?.query;
        if (typeof query !== "string" || !query.trim() || query.length > 200)
          throw new Error("Invalid query");
        const hits = [];
        for (const id of allowed()) {
          if (exec.signal.aborted) throw new Error("Cancelled");
          const m = await store.get(id);
          for (const [index, line] of m.content.split("\n").entries()) {
            if (line.toLowerCase().includes(query.toLowerCase()))
              hits.push({
                text: line.slice(0, 500),
                ref: {
                  materialId: id,
                  revision: m.revision,
                  hash: m.hash,
                  startLine: index + 1,
                  endLine: index + 1,
                },
              });
            if (hits.length >= 20) return hits;
          }
        }
        return hits;
      },
    },
    {
      name: "material_read",
      description:
        "Read an exact source range from a selected material; never accepts host paths.",
      parameters: {
        type: "object",
        properties: {
          materialId: { type: "string" },
          revision: { type: "integer" },
          hash: { type: "string" },
          startLine: { type: "integer", minimum: 1 },
          endLine: { type: "integer", minimum: 1 },
        },
        required: ["materialId", "revision", "hash", "startLine", "endLine"],
        additionalProperties: false,
      },
      output,
      async execute(args, exec) {
        if (exec.signal.aborted) throw new Error("Cancelled");
        const ref = args as EvidenceRef;
        if (!ref || !allowed().has(ref.materialId))
          throw new Error("Material is not selected");
        return { text: await store.readEvidence(ref), ref };
      },
    },
  ];
}
