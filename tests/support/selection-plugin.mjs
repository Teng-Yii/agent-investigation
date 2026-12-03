export const name = "investigation-selection-probe";
export const inject = ["llm", "agents"];
export function apply(ctx) {
  ctx.on("llm/stream", async function* (options, next) {
    const agent = ctx.agents.get(options.sessionId);
    if (agent)
      agent.model.select({
        provider: "investigation-fake",
        model: "fixture-strong",
      });
    yield* next();
  });
}
