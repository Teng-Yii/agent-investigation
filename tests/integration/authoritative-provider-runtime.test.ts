import { expect, test } from "vitest";
import { createServer } from "node:http";
import {
  mkdtemp,
  mkdir,
  symlink,
  writeFile,
  readFile,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DeepSeekHarness } from "@deepseek-ai/dsh-sdk-client";
import {
  billionConfiguration,
  pinnedBillionEnvironment,
} from "../../packages/investigation/dist/context/billion-adapter.js";
import { realProviderPatch } from "../../packages/investigation/dist/provider/deepseek.js";

// Real child process, official API-key plugin and adapter, fake local HTTP provider,
// in-memory ledger fixture: no database and no paid/network provider calls.
test.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
])(
  "generated real profile enforces authoritative usage in a child (complete=%s, billion=%s)",
  async (complete, billion) => {
    const dir = await mkdtemp(join(tmpdir(), "usage-runtime-"));
    const trace = join(dir, "trace.jsonl");
    if (billion) {
      const plugins = join(dir, "home/profiles/sdk-minimal/node_modules");
      await mkdir(plugins, { recursive: true });
      await symlink(
        resolve("node_modules/billion-context"),
        join(plugins, "billion-context"),
      );
      await writeFile(
        join(dir, "bili.json"),
        JSON.stringify(billionConfiguration(32000)),
      );
    }
    let calls = 0;
    const server = createServer((req, res) => {
      if (req.url !== "/anthropic/v1/messages") {
        res.writeHead(404).end();
        return;
      }
      calls++;
      req.resume();
      const events = [
        {
          type: "message_start",
          message: {
            id: "fixture",
            role: "assistant",
            model: "deepseek-flash",
            content: [],
            usage: { input_tokens: 10, output_tokens: 0 },
          },
        },
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "fixture-complete" },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn" },
          ...(complete ? { usage: { output_tokens: 3 } } : {}),
        },
        { type: "message_stop" },
      ];
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        events
          .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
          .join(""),
      );
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address() as { port: number };
    const patch = join(dir, "provider.patch.yml");
    await writeFile(
      patch,
      realProviderPatch().replace(
        "https://api.deepseek.com/anthropic",
        `http://127.0.0.1:${address.port}/anthropic`,
      ) +
        `- insert:
    - id: fixture-meter
      name: ${JSON.stringify(resolve("tests/support/authoritative-meter-plugin.ts"))}
${
  billion
    ? `    - id: typert
      name: '@deepseek-ai/dsh-typert-registry'
    - id: commands
      name: '@deepseek-ai/dsh-commands'
    - id: readiness
      name: ${JSON.stringify(resolve("packages/investigation/dist/plugin.js"))}
      config:
        contextMode: billion
`
    : ""
}`,
    );
    const harness = new DeepSeekHarness({
      profile: "sdk-minimal",
      dshHome: join(dir, "home"),
      processCwd: dir,
      patches: [
        resolve("profiles/investigation.patch.yml"),
        ...(billion
          ? [
              resolve("node_modules/billion-context/dsh.bundle.patch.yml"),
              resolve("profiles/context-billion.patch.yml"),
            ]
          : []),
        patch,
      ],
      provider: "deepseek-official",
      model: "deepseek-flash",
      maxTokens: 100,
      env: {
        ...pinnedBillionEnvironment,
        BILI_SESSIONS_DIR: join(dir, "bili-sessions"),
        BILI_CONFIG_FILE: join(dir, "bili.json"),
        PATH: process.env.PATH,
        NODE_OPTIONS:
          "--import=" + resolve("tests/support/loopback-only-fetch.mjs"),
        HOME: dir,
        XDG_CONFIG_HOME: join(dir, "config"),
        XDG_STATE_HOME: join(dir, "state"),
        DEEPSEEK_API_KEY: "fixture-not-a-secret",
        INVESTIGATION_USAGE_TRACE: trace,
      },
      initializeTimeoutMs: 10000,
      requestTimeoutMs: 10000,
    });
    try {
      let result;
      try {
        result = await harness.run("Return the fixture response.");
      } catch (error) {
        if (complete) throw error;
      }
      const entries = (await readFile(trace, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(calls).toBe(1);
      if (billion) {
        const proxy = (
          await readFile(
            join(dir, "state/billion-context/proxy-origin"),
            "utf8",
          )
        ).trim();
        const origin = proxy.startsWith("{") ? JSON.parse(proxy).origin : proxy;
        expect(new URL(origin).hostname).toBe("127.0.0.1");
      }
      if (complete) {
        expect(result?.finalResponse).toBe("fixture-complete");
        expect(entries.map((e) => e.status)).toEqual(["reserved", "settled"]);
        expect(entries[1].value.amount.units).toBe("16");
        expect(entries[1].value.usage.outputTokens).toBe(3);
      } else {
        expect(entries.map((e) => e.status)).toEqual(["reserved", "unknown"]);
      }
    } finally {
      await harness.close();
      if (billion) {
        try {
          const raw = (
            await readFile(
              join(dir, "state/billion-context/proxy-origin"),
              "utf8",
            )
          ).trim();
          const origin = raw.startsWith("{") ? JSON.parse(raw).origin : raw;
          if (new URL(origin).hostname === "127.0.0.1")
            await fetch(origin + "/__bili/shutdown", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: "{}",
              signal: AbortSignal.timeout(2000),
            });
        } catch {
          /* Startup may have failed before creating a proxy. */
        }
      }
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      await rm(dir, { recursive: true, force: true });
    }
  },
);
