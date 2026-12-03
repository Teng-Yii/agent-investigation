import { expect, test, vi } from "vitest";
import { apply } from "../../packages/investigation/demo/provider.mjs";

test("the demo determines Skill progress from this session's receipt, including after restart", async () => {
  const registerAdapter = vi.fn();
  apply({ llm: { registerAdapter } });
  const adapter = registerAdapter.mock.calls[0][1];
  const prompt = {
    role: "user",
    content: [
      {
        type: "text",
        text: 'INVESTIGATION_INPUT={"skill":{"hash":"fixture"},"materials":[]}',
      },
    ],
  };
  const receipt = {
    role: "tool",
    toolCallId: "demo-skill",
    content: [
      { type: "text", text: '{"hash":"fixture","text":"fixture skill"}' },
    ],
  };
  const run = (...messages: unknown[]) =>
    Array.fromAsync(
      adapter.stream({ sessionId: "fixture", messages: [prompt, ...messages] }),
    );
  expect(await run(receipt)).toContainEqual(
    expect.objectContaining({ type: "text-delta" }),
  );
  expect(await run()).toContainEqual(
    expect.objectContaining({ type: "tool-call-delta", name: "skill_read" }),
  );
  await expect(run({ ...receipt, isError: true })).rejects.toThrow(
    "demo-skill",
  );
});
