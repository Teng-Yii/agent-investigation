import { expect, test, vi } from "vitest";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DeepSeekHarness } from "@deepseek-ai/dsh-sdk-client";
import { ClaudeCodeAdapter } from "../../packages/investigation/dist/provider/managed-claude-code.js";
import { verifiedManagedChunks } from "../../packages/investigation/dist/provider/managed-wire.js";
import {
  managedProviderPatch,
  parseManagedCatalog,
  routeSelection,
} from "../../packages/investigation/dist/provider/catalog.js";

function frame(
  res: ServerResponse,
  event: Record<string, unknown>,
  label = event.type,
) {
  res.write(
    (label ? "event: " + label + "\n" : "") +
      "data: " +
      JSON.stringify(event) +
      "\n\n",
  );
}
const answer = "fixture investigation completed";
const tool = "fixture_observation";
function messages(
  res: ServerResponse,
  model: string,
  useTool: boolean,
  cli: boolean,
) {
  const value = cli
    ? JSON.stringify(
        useTool
          ? { kind: "tool", name: tool, arguments: {} }
          : { kind: "answer", text: answer },
      )
    : answer;
  const native = useTool && !cli;
  const textBlock = { type: "text", text: "" },
    toolBlock = {
      type: "tool_use",
      id: "tool_for_fixture",
      name: tool,
      input: {},
    };
  frame(res, {
    type: "message_start",
    message: {
      id: "msg_local",
      model,
      role: "assistant",
      type: "message",
      content: [],
      stop_reason: null,
      usage: {
        input_tokens: 7,
        cache_read_input_tokens: 3,
        cache_creation_input_tokens: 0,
        output_tokens: 0,
      },
    },
  });
  frame(res, {
    type: "content_block_start",
    index: 0,
    content_block: native ? toolBlock : textBlock,
  });
  frame(res, {
    type: "content_block_delta",
    index: 0,
    delta: native
      ? { type: "input_json_delta", partial_json: "{}" }
      : { type: "text_delta", text: value },
  });
  frame(res, { type: "content_block_stop", index: 0 });
  frame(res, {
    type: "message_delta",
    delta: {
      stop_reason: native ? "tool_use" : "end_turn",
      stop_sequence: null,
    },
    usage: { output_tokens: 11 },
  });
  frame(res, { type: "message_stop" });
}
function chat(res: ServerResponse, model: string, useTool: boolean) {
  const part = (choices: unknown[], extra = {}) =>
    frame(res, {
      id: "chat_local",
      object: "chat.completion.chunk",
      created: 1,
      model,
      choices,
      ...extra,
    });
  part([
    {
      index: 0,
      delta: useTool
        ? {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "tool_for_fixture",
                type: "function",
                function: { name: tool, arguments: "{}" },
              },
            ],
          }
        : { role: "assistant", content: answer },
      finish_reason: null,
    },
  ]);
  part([
    { index: 0, delta: {}, finish_reason: useTool ? "tool_calls" : "stop" },
  ]);
  part([], {
    usage: {
      prompt_tokens: 10,
      prompt_tokens_details: { cached_tokens: 3 },
      completion_tokens: 11,
      total_tokens: 21,
    },
  });
  res.write("data: [DONE]\n\n");
}
function responses(res: ServerResponse, model: string, useTool: boolean) {
  const item = useTool
    ? {
        type: "function_call",
        id: "fc_local",
        call_id: "call_local",
        name: tool,
        arguments: "{}",
      }
    : {
        type: "message",
        id: "msg_local",
        role: "assistant",
        content: [{ type: "output_text", text: answer }],
      };
  frame(res, {
    type: "response.output_item.added",
    output_index: 0,
    item: useTool ? { ...item, arguments: "" } : { ...item, content: [] },
  });
  if (useTool)
    frame(res, {
      type: "response.function_call_arguments.delta",
      output_index: 0,
      item_id: item.id,
      delta: "{}",
    });
  else {
    frame(res, {
      type: "response.content_part.added",
      output_index: 0,
      content_index: 0,
      item_id: item.id,
      part: { type: "output_text", text: "" },
    });
    frame(res, {
      type: "response.output_text.delta",
      output_index: 0,
      content_index: 0,
      item_id: item.id,
      delta: answer,
    });
  }
  frame(res, { type: "response.output_item.done", output_index: 0, item });
  frame(res, {
    type: "response.completed",
    response: {
      id: "resp_local",
      model,
      status: "completed",
      output: [item],
      usage: {
        input_tokens: 10,
        input_tokens_details: { cached_tokens: 3 },
        output_tokens: 11,
        output_tokens_details: { reasoning_tokens: 2 },
        total_tokens: 21,
      },
    },
  });
}

test.each(["deepseek", "qwen", "gpt", "claude", "gateway", "claude-code"])(
  "configured %s route exchanges an authorized tool result with stock DSH and two metered calls",
  async (id) => {
    const config = JSON.parse(
        await readFile("examples/models/installer.json", "utf8"),
      ),
      route = config.routes.find((r: { id: string }) => r.id === id);
    const dir = await mkdtemp(join(tmpdir(), "investigation-route-"));
    const seen: {
      path: string;
      model: string;
      tools: boolean;
      history: boolean;
      credential: boolean;
    }[] = [];
    const server = createServer(async (req, res) => {
      const parts = [];
      for await (const c of req) parts.push(c);
      const raw = Buffer.concat(parts).toString("utf8"),
        body = JSON.parse(raw);
      seen.push({
        path: req.url!.split("?")[0],
        model: body.model,
        tools: raw.includes(tool),
        history: raw.includes("synthetic evidence row"),
        credential:
          [req.headers["x-api-key"], req.headers.authorization].includes(
            "offline-fixture",
          ) || req.headers.authorization === "Bearer offline-fixture",
      });
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (route.protocol === "chat-completions")
        chat(res, route.model, seen.length === 1);
      else if (route.protocol === "openai-responses")
        responses(res, route.model, seen.length === 1);
      else messages(res, route.model, seen.length === 1, id === "claude-code");
      res.end();
    });
    let harness: DeepSeekHarness | undefined;
    try {
      await new Promise<void>((ok, no) => {
        server.once("error", no);
        server.listen(0, "127.0.0.1", ok);
      });
      route.baseUrl =
        "http://127.0.0.1:" +
        (server.address() as AddressInfo).port +
        (["chat-completions", "openai-responses"].includes(route.protocol)
          ? "/v1"
          : "");
      const catalog = parseManagedCatalog({
        ...config,
        defaultRoute: id,
        routes: [route],
      });
      const patch = join(dir, "managed.yml"),
        trace = join(dir, "usage.jsonl");
      await writeFile(
        patch,
        managedProviderPatch(catalog) +
          "- insert:\n    - id: managed-observer\n      name: " +
          JSON.stringify(resolve("tests/support/managed-route-probe.mjs")) +
          "\n",
      );
      harness = new DeepSeekHarness({
        profile: "sdk-minimal",
        dshHome: join(dir, "dsh"),
        processCwd: dir,
        patches: [resolve("profiles/investigation.patch.yml"), patch],
        ...routeSelection(route),
        maxTokens: 2048,
        env: {
          PATH: process.env.PATH,
          [route.credentialEnv]: "offline-fixture",
          MANAGED_TEST_TRACE: trace,
          NODE_OPTIONS:
            "--import=" + resolve("tests/support/loopback-only-fetch.mjs"),
        },
        initializeTimeoutMs: 15000,
        requestTimeoutMs: 45000,
      });
      const out = await harness.run(
        "Read the fixture observation before returning the fixture answer.",
      );
      expect(
        out.finalResponse,
        "Synthetic upstream requests: " + seen.length,
      ).toContain(answer);
      expect(seen).toHaveLength(2);
      expect(seen[0]).toMatchObject({
        tools: true,
        model: route.model,
        credential: true,
      });
      expect(seen[1].history).toBe(true);
      const rows = (await readFile(trace, "utf8"))
        .trim()
        .split("\n")
        .map((x) => JSON.parse(x));
      expect(rows.filter((x) => x.tool)).toHaveLength(1);
      expect(rows.filter((x) => x.usage).map((x) => x.usage)).toEqual(
        Array(2).fill(
          expect.objectContaining({
            inputTokens: 7,
            cacheReadTokens: 3,
            outputTokens: 11,
          }),
        ),
      );
    } finally {
      await harness?.close();
      server.closeAllConnections();
      await new Promise<void>((ok) => server.close(() => ok()));
      await rm(dir, { recursive: true, force: true });
    }
  },
  60000,
);

test("cancelling a live Claude Code turn closes the upstream connection and makes no retry", async () => {
  const catalog = parseManagedCatalog(
    JSON.parse(await readFile("examples/models/installer.json", "utf8")),
  );
  const template = catalog.routes.find((r) => r.protocol === "claude-code")!;
  const aborter = new AbortController();
  const arrived = Promise.withResolvers<void>(),
    closed = Promise.withResolvers<void>();
  let calls = 0;
  const upstream = createServer((req, res) => {
    calls++;
    req.resume();
    res.on("close", () => closed.resolve());
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(": waiting\n\n");
    arrived.resolve();
  });
  try {
    await new Promise<void>((ok, no) => {
      upstream.once("error", no);
      upstream.listen(0, "127.0.0.1", ok);
    });
    vi.stubEnv("INTEGRATION_CLAUDE_API_KEY", "synthetic-only");
    const route = {
      ...template,
      credentialEnv: "INTEGRATION_CLAUDE_API_KEY",
      baseUrl: "http://127.0.0.1:" + (upstream.address() as AddressInfo).port,
    };
    const adapter = new ClaudeCodeAdapter(route),
      opts = {
        ...routeSelection(route),
        maxTokens: 2048,
        messages: [
          {
            role: "user" as const,
            content: [{ type: "text" as const, text: "Fixture only" }],
          },
        ],
        signal: aborter.signal,
      };
    const run = Array.fromAsync(
      verifiedManagedChunks(opts.provider, () => adapter.stream(opts)),
    );
    const failure = expect(run).rejects.toThrow();
    await arrived.promise;
    aborter.abort();
    await failure;
    await closed.promise;
    expect(calls).toBe(1);
  } finally {
    aborter.abort();
    vi.unstubAllEnvs();
    upstream.closeAllConnections();
    await new Promise<void>((ok) => upstream.close(() => ok()));
  }
}, 15000);
