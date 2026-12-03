import { test, expect } from "vitest";
import { remainingCalls } from "../../packages/investigation/src/budget/call-capacity";
test("planner honors child cap and shared parent consumption", async () => {
  const pool: any = {
    query: async () => ({
      rows: [
        { id: "i", max_calls: 10, direct_calls: 8, total_calls: 8 },
        { id: "p", max_calls: 10, direct_calls: 0, total_calls: 9 },
      ],
    }),
  };
  expect(await remainingCalls(pool, "i")).toBe(1);
});
test("closed and unknown accounts have no planned capacity", async () => {
  expect(
    await remainingCalls({ query: async () => ({ rows: [] }) } as any, "i"),
  ).toBe(0);
  expect(
    await remainingCalls(
      {
        query: async () => ({
          rows: [{ id: "i", closed: true, direct_calls: 0, total_calls: 0 }],
        }),
      } as any,
      "i",
    ),
  ).toBe(0);
});
