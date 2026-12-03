import { test, expect } from "vitest";
import { withInvestigationKey } from "../../packages/investigation/src/web/team/idempotency";
test("lost response reuses request key across retry, confirmed success allows explicit next run", async () => {
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      values.set(key, value);
    },
    removeItem: (key: string) => {
      values.delete(key);
    },
  };
  const keys: string[] = [];
  const input = { question: "same", materialIds: ["one"] };
  await expect(
    withInvestigationKey(
      "actor",
      "incident",
      input,
      async (key) => {
        keys.push(key);
        throw Error("lost response");
      },
      storage,
    ),
  ).rejects.toThrow("lost response");
  await withInvestigationKey(
    "actor",
    "incident",
    input,
    async (key) => {
      keys.push(key);
    },
    storage,
  );
  await withInvestigationKey(
    "actor",
    "incident",
    input,
    async (key) => {
      keys.push(key);
    },
    storage,
  );
  expect(keys[0]).toBe(keys[1]);
  expect(keys[2]).not.toBe(keys[1]);
  expect([...values.values()]).toHaveLength(0);
});
