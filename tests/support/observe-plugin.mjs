import { appendFileSync } from "node:fs";
export const name = "investigation-attempt-probe";
export const inject = ["llm"];
export function apply(ctx) {
  ctx.on("llm/stream", async function* (options, next) {
    appendFileSync(
      process.env.INVESTIGATION_TEST_TRACE,
      JSON.stringify({
        event: "observed",
        sessionId: options.sessionId,
        purpose: options.purpose ?? null,
      }) + "\n",
    );
    yield* next();
  });
}
