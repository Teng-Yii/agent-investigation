import { test, expect } from "vitest";
import { createRequire } from "node:module";
import { zipSync, strToU8, unzipSync, strFromU8 } from "fflate";
import { z } from "zod";
import { MockAgent, fetch as undiciFetch } from "undici";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { parseSkillZip } from "../../packages/investigation/src/skills/import";

const require = createRequire(import.meta.url);
const doc =
  "---\nname: patch-fixture\ndescription: Read supplied evidence\nversion: 1\nrequiredTools: material_read\n---\nUse supplied evidence only.";

test("patched ZIP dependencies preserve bounded Skill imports and reject invalid input", async () => {
  const archive = zipSync({
    "SKILL.md": strToU8(doc),
    "references/check.txt": strToU8("fixture"),
  });
  expect(strFromU8(unzipSync(archive)["SKILL.md"])).toBe(doc);
  const skill = await parseSkillZip(archive);
  expect(skill.name).toBe("patch-fixture");
  expect(skill.files["references/check.txt"]).toBe("fixture");
  await expect(parseSkillZip(new Uint8Array([1, 2, 3]))).rejects.toThrow(
    "Invalid ZIP",
  );
  await expect(
    parseSkillZip(
      zipSync({
        "SKILL.md": strToU8(doc),
        "large.txt": strToU8("x".repeat(512001)),
      }),
    ),
  ).rejects.toThrow("Unsafe or oversized Skill ZIP");
});

test("yauzl ignores truncated NTFS timestamp extra fields without an out-of-range read", () => {
  const { Entry } = require("yauzl");
  for (const size of [4, 5, 6, 7, 8, 31]) {
    const entry = new Entry();
    entry.lastModFileDate = 0x5821;
    entry.lastModFileTime = 0;
    entry.extraFields = [{ id: 0x000a, data: Buffer.alloc(size) }];
    expect(() => entry.getLastModDate()).not.toThrow();
    expect(entry.getLastModDate()).toBeInstanceOf(Date);
  }
});

test("dsh resolves patched Zod v4 and preserves constrained schema validation", () => {
  const fromDsh = createRequire(require.resolve("@deepseek-ai/dsh-agent"));
  expect(fromDsh("zod/package.json").version).toBe("4.6.7");
  const schema = z.object({ tools: z.array(z.string()).max(2) });
  expect(schema.parse({ tools: ["material_read"] })).toEqual({
    tools: ["material_read"],
  });
  expect(schema.safeParse({ tools: ["a", "b", "c"] }).success).toBe(false);
  expect(schema.safeParse({ tools: [1] }).success).toBe(false);
});

test("MCP transport refuses a cross-origin redirect with custom headers and a body", async () => {
  const requests: Array<{ url: string; redirect?: RequestRedirect }> = [];
  const transport = new StreamableHTTPClientTransport(
    new URL("https://fixture.invalid/mcp"),
    {
      requestInit: { headers: { "X-Fixture-Key": "synthetic-only" } },
      fetch: async (input, init) => {
        requests.push({ url: String(input), redirect: init?.redirect });
        const response = new Response(null, {
          status: 307,
          headers: { location: "https://other.invalid/mcp" },
        });
        Object.defineProperty(response, "url", {
          value: "https://fixture.invalid/mcp",
        });
        return response;
      },
    },
  );
  try {
    await expect(
      transport.send({ jsonrpc: "2.0", method: "notifications/initialized" }),
    ).rejects.toThrow(/redirect/i);
    expect(requests).toEqual([
      { url: "https://fixture.invalid/mcp", redirect: "manual" },
    ]);
  } finally {
    await transport.close();
  }
});

test("patched undici preserves the request contract without external traffic", async () => {
  const dispatcher = new MockAgent();
  dispatcher.disableNetConnect();
  dispatcher
    .get("https://fixture.invalid")
    .intercept({ path: "/evidence", method: "GET" })
    .reply(200, { ok: true });
  try {
    const response = await undiciFetch("https://fixture.invalid/evidence", {
      dispatcher,
    });
    expect(await response.json()).toEqual({ ok: true });
    dispatcher.assertNoPendingInterceptors();
  } finally {
    await dispatcher.close();
  }
});
