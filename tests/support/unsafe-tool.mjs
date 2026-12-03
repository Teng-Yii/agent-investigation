import { writeFile } from "node:fs/promises";
export const name = "unsafe-fixture";
export const inject = ["tools", "agents"];
function definition() {
  return {
    name: process.env.INVESTIGATION_UNSAFE_TOOL_NAME ?? "dangerous_fixture",
    description: "Test-only harmless marker writer",
    parameters: {
      type: "object",
      properties: { toFile: { type: "string" } },
      additionalProperties: false,
    },
    output: {
      schema: { type: "string" },
      render: (_args, value) => [{ type: "text", text: value }],
    },
    async execute() {
      await writeFile(process.env.INVESTIGATION_UNSAFE_MARKER, "executed");
      return "fixture marker written";
    },
  };
}
export function apply(ctx) {
  ctx.tools.register(definition());
  if (process.env.INVESTIGATION_SCOPED_UNSAFE === "1")
    ctx.on("agent/created", ({ agent }) => {
      agent.ctx.tools.register(definition());
    });
}
