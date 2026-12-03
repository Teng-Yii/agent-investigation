import { appendFile } from "node:fs/promises";
import { verifiedManagedChunks } from "../../packages/investigation/dist/provider/managed-wire.js";
export const inject = ["llm", "tools"];
export function apply(ctx) {
  const trace = (entry) =>
    appendFile(process.env.MANAGED_TEST_TRACE, JSON.stringify(entry) + "\n");
  ctx.tools.register({
    name: "fixture_observation",
    description: "Read the synthetic test observation",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    output: {
      schema: { type: "string" },
      render: (_args, result) => [{ type: "text", text: result }],
    },
    async execute() {
      await trace({ tool: true });
      return "synthetic evidence row";
    },
  });
  ctx.on("llm/stream", async function* (options, next) {
    for await (const chunk of verifiedManagedChunks(options.provider, next)) {
      if (chunk.type === "usage") await trace({ usage: chunk.usage });
      yield chunk;
    }
  });
}
