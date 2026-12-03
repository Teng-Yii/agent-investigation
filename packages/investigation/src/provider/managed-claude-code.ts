import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createInterface } from "node:readline";
import {
  LlmAdapter,
  LlmError,
  ToolCallId,
  resolveRetryPolicy,
  type GenerateOptions,
  type StreamChunk,
  type TokenUsage,
} from "@deepseek-ai/dsh-llm";
import { routeSelection, type ManagedRoute } from "./catalog.js";
import {
  endpoint,
  managedDispatch,
  recordManagedUsage,
} from "./managed-wire.js";
import { authoritativeStream } from "./managed-usage.js";

const directive =
  "You are an investigation reasoning step. The input contains a chronological transcript and the exact catalog of read-only investigation tools. Follow the investigation system instructions. Reply with one JSON object: to invoke a listed tool use {\u0022kind\u0022:\u0022tool\u0022,\u0022name\u0022:\u0022tool name\u0022,\u0022arguments\u0022:{...}}. The investigation runtime validates and executes it and supplies the result in the next turn. For a final response use {\u0022kind\u0022:\u0022answer\u0022,\u0022text\u0022:\u0022the exact requested final answer or serialized report JSON\u0022}. Never execute a local command or use a tool outside this catalog.";
const fail = (message: string) => new LlmError(message, "MALFORMED_RESPONSE");
const maxBytes = 8 * 1024 * 1024;
async function readJson(req: IncomingMessage) {
  const buffers: Buffer[] = [];
  let size = 0;
  for await (const part of req) {
    size += part.length;
    if (size > maxBytes) throw fail("Claude Code 请求过大");
    buffers.push(part);
  }
  return JSON.parse(Buffer.concat(buffers).toString("utf8"));
}
/** One ephemeral CLI turn has exactly one independently reserved Messages request.
 * The actual provider credential never leaves the parent process. */
async function relay(
  route: ManagedRoute,
  credential: string,
  token: string,
  signal: AbortSignal,
  maxTokens: number,
) {
  const dispatch = managedDispatch(routeSelection(route).provider);
  let sent = false,
    receipt: TokenUsage | undefined;
  const server = createServer(async (req, res) => {
    if (
      req.headers["x-api-key"] !== token ||
      req.method !== "POST" ||
      req.url?.split("?")[0] !== "/v1/messages" ||
      sent
    ) {
      res.writeHead(403);
      res.end();
      return;
    }
    sent = true;
    try {
      const wire = await readJson(req);
      if (
        wire.model !== route.model ||
        wire.stream !== true ||
        !Array.isArray(wire.messages) ||
        (wire.tools?.length ?? 0) > 0 ||
        signal.aborted
      )
        throw fail("Claude Code 请求不符合所选路线");
      // Keep control of the ceiling and the billed service tier even if CLI defaults change.
      const outbound = {
        model: route.model,
        system: wire.system,
        messages: wire.messages,
        stream: true,
        max_tokens: maxTokens,
      };
      const controller = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) controller.abort();
      });
      dispatch();
      const response = await fetch(endpoint(route), {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          "x-api-key": credential,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify(outbound),
        signal: AbortSignal.any([signal, controller.signal]),
      });
      if (
        !response.ok ||
        !response.body ||
        !response.headers.get("content-type")?.includes("text/event-stream")
      ) {
        await response.body?.cancel().catch(() => {});
        throw fail("Claude Code 上游请求未成功");
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const body = authoritativeStream(
        response.body,
        "anthropic-messages",
        (u) => {
          receipt = u;
        },
        route.price,
      );
      await pipeline(
        Readable.fromWeb(
          body as unknown as Parameters<typeof Readable.fromWeb>[0],
        ),
        res,
        { signal },
      );
    } catch {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(
          '{"error":{"type":"api_error","message":"Investigation request rejected"}}',
        );
      } else res.destroy();
    }
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  const listening = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await listening;
  return {
    origin: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
    usage: () => receipt,
    close: async () => {
      const ended = once(server, "close");
      server.close();
      server.closeAllConnections();
      await ended;
    },
  };
}

function transcript(options: GenerateOptions) {
  return JSON.stringify({
    system: options.system,
    messages: options.messages.map((m) => ({
      role: m.role,
      ...(m.role === "tool" ? { toolCallId: m.toolCallId } : {}),
      content: m.content.filter((b) => ["text", "tool-call"].includes(b.type)),
    })),
    tools: options.tools ?? [],
  });
}
function decode(text: string) {
  try {
    return JSON.parse(
      text
        .trim()
        .replace(/^\x60\x60\x60(?:json)?\s*/i, "")
        .replace(/\s*\x60\x60\x60$/, ""),
    );
  } catch {
    throw fail("Claude Code 返回了无法解析的调查结果");
  }
}
export class ClaudeCodeAdapter extends LlmAdapter {
  constructor(readonly route: ManagedRoute) {
    super();
  }
  override providerRetryPolicy() {
    return resolveRetryPolicy({ mode: "normal", maxRetries: 0 }, "claude-code");
  }
  override async resolveModel(provider: string, model: string) {
    if (
      provider !== routeSelection(this.route).provider ||
      model !== this.route.model
    )
      throw fail("未知 Claude Code 路线");
    return {
      provider,
      id: model,
      name: this.route.label,
      context: { contextWindow: this.route.price.maxInputTokens },
      defaultMaxTokens: 2048,
    };
  }
  override async *stream(
    options: GenerateOptions,
  ): AsyncGenerator<StreamChunk> {
    await this.resolveModel(options.provider, options.model);
    const secret = process.env[this.route.credentialEnv]?.trim();
    if (!secret)
      throw new LlmError("Claude Code 路线未配置凭据", "MISSING_CREDENTIAL");
    const limit = options.maxTokens ?? 2048;
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > this.route.price.maxOutputTokens
    )
      throw fail("Claude Code 输出上限无效");
    const aborter = new AbortController(),
      timeout = AbortSignal.timeout(120000);
    const signal = AbortSignal.any([
      aborter.signal,
      timeout,
      ...(options.signal ? [options.signal] : []),
    ]);
    signal.throwIfAborted();
    const scratch = await mkdtemp(join(tmpdir(), "investigation-claude-code-"));
    let proxy: Awaited<ReturnType<typeof relay>> | undefined;
    try {
      const token = randomUUID();
      proxy = await relay(this.route, secret, token, signal, limit);
      const child = spawn(
        "claude",
        [
          "--bare",
          "--print",
          "--verbose",
          "--output-format",
          "stream-json",
          "--tools",
          "",
          "--permission-mode",
          "dontAsk",
          "--strict-mcp-config",
          "--mcp-config",
          '{"mcpServers":{}}',
          "--setting-sources",
          "",
          "--disable-slash-commands",
          "--no-session-persistence",
          "--model",
          this.route.model,
          "--system-prompt",
          directive,
        ],
        {
          cwd: scratch,
          env: {
            PATH: process.env.PATH,
            LANG: process.env.LANG,
            CLAUDE_CONFIG_DIR: scratch,
            ANTHROPIC_BASE_URL: proxy.origin,
            ANTHROPIC_API_KEY: token,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            DISABLE_TELEMETRY: "1",
            DISABLE_ERROR_REPORTING: "1",
            DISABLE_AUTOUPDATER: "1",
          },
          stdio: ["pipe", "pipe", "ignore"],
          shell: false,
        },
      );
      const exited = new Promise<number | null>((resolve, reject) => {
        child.once("error", () =>
          reject(fail("无法启动本机 Claude Code，检查 claude 命令")),
        );
        child.once("close", (code) => resolve(code));
      });
      void exited.catch(() => {});
      const stop = () => child.kill("SIGKILL");
      signal.addEventListener("abort", stop, { once: true });
      let output: string | undefined;
      try {
        if (signal.aborted) stop();
        child.stdin.on("error", () => {});
        child.stdin.end(transcript(options));
        for await (const line of createInterface({ input: child.stdout })) {
          if (Buffer.byteLength(line) > maxBytes)
            throw fail("Claude Code 事件超过限制");
          const event = decode(line);
          if (
            event.type === "result" &&
            !event.is_error &&
            event.subtype === "success" &&
            typeof event.result === "string"
          )
            output = event.result;
        }
        const code = await exited;
        signal.throwIfAborted();
        if (code !== 0 || output === undefined)
          throw fail("Claude Code 未返回成功结果");
      } finally {
        signal.removeEventListener("abort", stop);
        if (child.exitCode === null && child.signalCode === null) stop();
        await exited.catch(() => {});
      }
      const usage = proxy.usage();
      if (!usage) throw fail("Claude Code 未返回可核实的请求用量");
      const reply = decode(output);
      if (reply.kind === "tool") {
        if (
          !options.tools?.some((t) => t.name === reply.name) ||
          !reply.arguments ||
          typeof reply.arguments !== "object" ||
          Array.isArray(reply.arguments)
        )
          throw fail("Claude Code 请求了无效调查工具");
        const id = ToolCallId(randomUUID()),
          args = JSON.stringify(reply.arguments);
        yield { type: "block-start", blockType: "tool-call", index: 0 };
        yield {
          type: "tool-call-delta",
          index: 0,
          id,
          name: reply.name,
          argumentsDelta: args,
        };
        yield {
          type: "block-end",
          index: 0,
          block: { type: "tool-call", id, name: reply.name, arguments: args },
        };
      } else {
        if (reply.kind !== "answer" || typeof reply.text !== "string")
          throw fail("Claude Code 返回的调查响应格式无效");
        yield { type: "block-start", blockType: "text", index: 0 };
        yield { type: "text-delta", index: 0, text: reply.text };
        yield {
          type: "block-end",
          index: 0,
          block: { type: "text", text: reply.text },
        };
      }
      recordManagedUsage(options.provider, usage);
      yield { type: "usage", usage };
      yield {
        type: "finish",
        reason: { kind: reply.kind === "tool" ? "tool-calls" : "stop" },
      };
    } finally {
      aborter.abort();
      await proxy?.close();
      await rm(scratch, { recursive: true, force: true });
    }
  }
}
