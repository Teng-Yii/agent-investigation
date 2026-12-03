// This fixture runs the ordinary installed-model entry against a local Messages endpoint.
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { DemoAdapter } from "../../packages/investigation/demo/provider.mjs";

const adapter = new DemoAdapter();
const firstUse = process.argv.includes("--first-use");
let modelRequests = 0;
function messages(wire) {
  return wire.flatMap((m) => {
    const content =
      typeof m.content === "string"
        ? [{ type: "text", text: m.content }]
        : m.content;
    return [
      { role: m.role, content: content.filter((b) => b.type === "text") },
      ...content
        .filter((b) => b.type === "tool_result")
        .map((b) => ({
          role: "tool",
          toolCallId: b.tool_use_id,
          isError: b.is_error === true,
          content:
            typeof b.content === "string"
              ? [{ type: "text", text: b.content }]
              : b.content,
        })),
    ];
  });
}
const server = createServer(async (req, res) => {
  if (firstUse && req.method === "GET" && req.url === "/test/request-count") {
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ count: modelRequests }));
    return;
  }
  if (
    req.method !== "POST" ||
    new URL(req.url, "http://127.0.0.1").pathname !== "/v1/messages"
  ) {
    res.writeHead(404).end();
    return;
  }
  try {
    if (
      firstUse &&
      req.headers["x-api-key"] !== "test-first-setup-internal-only"
    ) {
      res.writeHead(401).end();
      return;
    }
    modelRequests++;
    let raw = "";
    for await (const b of req) raw += b;
    const body = JSON.parse(raw);
    const blocks = [];
    for await (const change of adapter.stream({
      messages: messages(body.messages),
      tools: body.tools,
    }))
      if (change.type === "block-end") blocks.push(change.block);
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (type, data) =>
      res.write(
        "event: " +
          type +
          "\ndata: " +
          JSON.stringify({ type, ...data }) +
          "\n\n",
      );
    send("message_start", {
      message: {
        id: "msg_" + randomUUID(),
        type: "message",
        role: "assistant",
        model: body.model,
        content: [],
        stop_reason: null,
        usage: {
          input_tokens: 100,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 20,
          output_tokens: 0,
        },
      },
    });
    for (const [index, b] of blocks.entries()) {
      const tool = b.type === "tool-call";
      send("content_block_start", {
        index,
        content_block: tool
          ? { type: "tool_use", id: b.id, name: b.name, input: {} }
          : { type: "text", text: "" },
      });
      send("content_block_delta", {
        index,
        delta: tool
          ? { type: "input_json_delta", partial_json: b.arguments }
          : { type: "text_delta", text: b.text },
      });
      send("content_block_stop", { index });
    }
    send("message_delta", {
      delta: {
        stop_reason: blocks.some((b) => b.type === "tool-call")
          ? "tool_use"
          : "end_turn",
        stop_sequence: null,
      },
      usage: { output_tokens: 42 },
    });
    send("message_stop", {});
    res.end();
  } catch {
    res.writeHead(500).end("Synthetic endpoint could not respond");
  }
});
await new Promise((ok) => server.listen(firstUse ? 14338 : 0, "127.0.0.1", ok));
const scratch = await mkdtemp(join(tmpdir(), "managed-workbench-"));
const localEndpoint = "http://127.0.0.1:" + server.address().port;
const price = {
  maxInputTokens: 32000,
  maxOutputTokens: 4096,
  inputRate: "2000000",
  cacheReadRate: "40000",
  cacheWriteRate: "2000000",
  outputRate: "8000000",
  reasoningIncludedInOutput: true,
};
const route = {
  id: "training-flash",
  label: "课堂练习 · 队列分析",
  protocol: "anthropic-messages",
  vendor: "custom",
  model: "training-flash",
  baseUrl: localEndpoint,
  credentialEnv: "TRAINING_API_KEY",
  currency: "CNY",
  price,
  priceVersion: "lesson-v1",
  priceCapturedAt: new Date().toISOString(),
  priceSource: "https://example.com/training-prices",
};
const file = join(scratch, "models.json");
if (!firstUse)
  await writeFile(
    file,
    JSON.stringify({
      version: 1,
      defaultRoute: route.id,
      budgets: {
        CNY: { totalUnits: "50000000", runUnits: "3000000", maxCalls: 300 },
        USD: { totalUnits: "5000000", runUnits: "1000000", maxCalls: 40 },
      },
      routes: [
        route,
        {
          ...route,
          id: "training-alt",
          label: "课堂练习 · 备用模型",
          model: "training-alt",
          currency: "USD",
        },
      ],
    }),
  );
const child = spawn(
  process.execPath,
  [
    resolve("scripts/start-demo.mjs"),
    "--managed",
    "--team",
    "--e2e",
    "--local-personal",
    "--port",
    firstUse ? "14339" : "4331",
  ],
  {
    env: {
      PATH: process.env.PATH,
      INVESTIGATION_MODELS_FILE: file,
      TRAINING_API_KEY: "synthetic-local-fixture",
    },
    stdio: "inherit",
  },
);
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, () => child.kill("SIGTERM"));
child.on("exit", async (code) => {
  server.closeAllConnections();
  server.close();
  await rm(scratch, { recursive: true, force: true });
  process.exitCode = code ?? 1;
});
