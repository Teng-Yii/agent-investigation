import { randomUUID } from "node:crypto";
export const name = "investigation-child-probe";
export const inject = ["llm", "agents"];
export function apply(ctx) {
  const spawned = new Set();
  ctx.on("llm/stream", async function* (options, next) {
    if (
      options.sessionId &&
      !options.sessionId.startsWith("g0-child-") &&
      !spawned.has(options.sessionId)
    ) {
      spawned.add(options.sessionId);
      const parent = ctx.agents.get(options.sessionId);
      const handle = await parent.ctx.agents.create({
        sessionId: "g0-child-" + randomUUID(),
        parentAgent: parent,
        meta: { cwd: process.cwd(), origin: "subagent" },
        agentOptions: {
          provider: "investigation-fake",
          model: "fixture",
          maxTokens: 100,
        },
      });
      try {
        handle.agent.send(
          {
            id: randomUUID(),
            role: "user",
            source: { kind: "user" },
            content: [{ type: "text", text: "child-fixture" }],
          },
          "next-turn",
          true,
        );
        await handle.agent.whenIdle();
      } finally {
        await handle.dispose();
      }
    }
    yield* next();
  });
}
