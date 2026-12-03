import type { ToolDefinition } from "@deepseek-ai/dsh-tools";
import type { SkillRegistry, SkillVersion } from "./registry.js";
export function skillTool(
  registry: SkillRegistry,
  version: SkillVersion,
): ToolDefinition {
  return {
    name: "skill_read",
    description:
      "Read a pinned Skill text/reference page. This does not grant new tool permissions.",
    parameters: {
      type: "object",
      properties: {
        reference: { type: "string" },
        page: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
    output: {
      schema: {},
      render: (_, v) => [{ type: "text", text: JSON.stringify(v) }],
    },
    async execute(args, exec) {
      if (exec.signal.aborted) throw Error("Cancelled");
      const { reference = "SKILL.md", page = 0 } = args as {
        reference?: string;
        page?: number;
      };
      if (
        typeof reference !== "string" ||
        !Number.isSafeInteger(page) ||
        page < 0
      )
        throw Error("Invalid Skill page");
      const text = await registry.loadSkill(version, reference);
      if (page * 10000 >= text.length && page !== 0)
        throw Error("Skill page unavailable");
      return {
        hash: version.hash,
        reference,
        page,
        text: text.slice(page * 10000, (page + 1) * 10000),
        more: text.length > (page + 1) * 10000,
      };
    },
  };
}
