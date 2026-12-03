import { test, expect } from "vitest";
import { applyInvestigationToolPolicy } from "../../packages/investigation/src/runtime/tool-policy";
import { createMemoryTools } from "../../packages/investigation/src/memory/tools";
import type { ExperienceStore } from "../../packages/investigation/src/memory/experience";

test("memory_recent is allowed without allowing arbitrary memory writes or file exports", () => {
  let guard: (exec: any) => unknown = () => "not installed";
  applyInvestigationToolPolicy({
    tools: {
      guard: (fn: typeof guard) => {
        guard = fn;
      },
    },
  } as any);
  expect(guard({ name: "memory_recent", arguments: {} })).toBeUndefined();
  expect(guard({ name: "memory_confirm", arguments: {} })).toBeTruthy();
  expect(
    guard({ name: "memory_recent", arguments: { toFile: "result.txt" } }),
  ).toBeTruthy();
});

test("cancelled recent discovery does not query or bind history", async () => {
  const store = {
    recentExperience: async () => {
      throw Error("unexpected database access");
    },
  } as unknown as ExperienceStore;
  const tool = createMemoryTools(store, {} as any, async () => {
    throw Error("unexpected consumption");
  }).find((t) => t.name === "memory_recent");
  expect(tool).toBeDefined();
  const cancel = new AbortController();
  cancel.abort();
  await expect(
    tool!.execute({}, { signal: cancel.signal } as any),
  ).rejects.toThrow("Cancelled");
});
