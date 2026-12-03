export const name = "investigation-cancel-probe";
export const inject = ["llm", "agents"];
export function apply(ctx) {
  ctx.on("llm/stream", async function* (options, next) {
    for await (const chunk of next()) {
      yield chunk;
      ctx.agents.get(options.sessionId)?.cancel({ kind: "user" });
      break;
    }
  });
}
