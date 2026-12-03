import { test, expect } from "vitest";
import { writeFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { installBillionAdapter } from "../../packages/investigation/src/context/billion-adapter";
function adapter(execute: any) {
  let tool: any = {
    parameters: {
      type: "object",
      properties: {
        blockId: { type: "string" },
        toFile: { type: "string" },
        full: { type: "boolean" },
      },
    },
    execute,
  };
  const ctx: any = {
    tools: {
      get: () => tool,
      register: (t: any) => {
        tool = t;
      },
    },
  };
  installBillionAdapter(ctx);
  return () => tool;
}
test("large upstream content restores in bounded verified pages, without exposing path", async () => {
  const files: string[] = [];
  const body = "原文 FACT ".repeat(1800) + "END_MARKER";
  const get = adapter(async () => {
    const path = join(tmpdir(), `acp-decompress-b1-${Date.now()}.txt`);
    files.push(path);
    await writeFile(path, body, { mode: 0o600 });
    return `[Block b1 content — 2 item(s), full]\nContent (${body.length} chars) written to: ${path}\nUse the read tool to access it.`;
  });
  try {
    const first = JSON.parse(
      await get().execute({ blockId: "b1", full: true, maxChars: 8000 }, {}),
    );
    expect(first.content).toBe(body.slice(0, 8000));
    expect(first.complete).toBe(false);
    expect(first.nextOffset).toBe(8000);
    expect(JSON.stringify(first)).not.toContain(tmpdir());
    const next = JSON.parse(
      await get().execute(
        {
          blockId: "b1",
          full: true,
          offset: first.nextOffset,
          maxChars: 12000,
          expectedHash: first.sha256,
        },
        {},
      ),
    );
    expect(first.content + next.content).toBe(body);
    expect(next.complete).toBe(true);
    await expect(
      get().execute({ blockId: "b1", offset: 8000, expectedHash: "wrong" }, {}),
    ).rejects.toThrow();
  } finally {
    await Promise.all(files.map((f) => rm(f, { force: true })));
  }
});
test("explicit paths, missing page binding, non-temp pointers and symlinks are rejected", async () => {
  let calls = 0;
  const get = adapter(async () => {
    calls++;
    return "[Block b1 content — 1 item(s)]\nContent (50 chars) written to: /etc/passwd\nUse the read tool to access it.";
  });
  await expect(
    get().execute({ blockId: "b1", toFile: "/tmp/out" }, {}),
  ).rejects.toThrow();
  await expect(
    get().execute({ blockId: "b1", offset: 1 }, {}),
  ).rejects.toThrow();
  expect(calls).toBe(0);
  await expect(get().execute({ blockId: "b1" }, {})).rejects.toThrow();
  const path = join(tmpdir(), `acp-decompress-b1-${Date.now()}.txt`);
  await symlink("/etc/passwd", path);
  const linked = adapter(
    async () =>
      `[Block b1 content — 1 item(s)]\nContent (50 chars) written to: ${path}\nUse the read tool to access it.`,
  );
  try {
    await expect(linked().execute({ blockId: "b1" }, {})).rejects.toThrow();
  } finally {
    await rm(path);
  }
});

test("invalid page bounds are rejected before upstream execution", async () => {
  let calls = 0;
  const get = adapter(async () => {
    calls++;
    return "unused";
  });
  for (const args of [
    { offset: -1 },
    { offset: 0.5 },
    { maxChars: 12001 },
    { maxChars: 0 },
    { imageRef: "list" },
  ])
    await expect(
      get().execute({ blockId: "b1", ...args }, {}),
    ).rejects.toThrow();
  expect(calls).toBe(0);
});
test("stale and oversized receipts fail without loading their files", async () => {
  for (const [size, time] of [
    [20, Date.now() - 60000],
    [5000000, Date.now()],
  ]) {
    const get = adapter(
      async () =>
        `[Block b1 content — 1 item(s)]\nContent (${size} chars) written to: ${join(tmpdir(), `acp-decompress-b1-${time}.txt`)}\nUse the read tool to access it.`,
    );
    await expect(get().execute({ blockId: "b1" }, {})).rejects.toThrow();
  }
});
