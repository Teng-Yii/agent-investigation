import {
  Client,
  StreamableHTTPClientTransport,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/client";
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import {
  SourceError,
  type CollectionContext,
  type McpConfig,
  type SourceAdapter,
} from "./types.js";

const messages = {
  INVALID_INPUT: "Invalid MCP source configuration or tool arguments.",
  FORBIDDEN: "MCP tool is not approved for read-only collection.",
  UNAVAILABLE: "MCP source could not complete the operation.",
  CANCELLED: "MCP source operation was cancelled.",
  LIMIT: "MCP source operation exceeded its resource limit.",
} as const;
const failure = (code: keyof typeof messages) =>
  new SourceError(code, messages[code]);
const toolName = /^[A-Za-z0-9_.:/-]{1,128}$/;
const validatorPath = createRequire(import.meta.url).resolve(
  "@modelcontextprotocol/client/validators/ajv",
);

async function validateArguments(
  schema: Tool["inputSchema"],
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) throw signal.reason;
  // Schema regexes and recursive references must not block the timeout/cancel
  // event loop. This fixed-code worker never fetches or receives credential bindings.
  const worker = new Worker(
    `
    const { parentPort, workerData } = require("node:worker_threads");
    try {
      const { AjvJsonSchemaValidator } = require(workerData.validatorPath);
      const result = new AjvJsonSchemaValidator().getValidator(workerData.schema)(workerData.args);
      parentPort.postMessage(result.valid);
    } catch { parentPort.postMessage(null); }
  `,
    {
      eval: true,
      workerData: { validatorPath, schema, args },
      resourceLimits: {
        maxOldGenerationSizeMb: 64,
        maxYoungGenerationSizeMb: 8,
        stackSizeMb: 2,
      },
      stdout: true,
      stderr: true,
    },
  );
  // Validator warnings can contain server-controlled text; never log it.
  worker.stdout?.resume();
  worker.stderr?.resume();
  let cancel: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      cancel = () => reject(signal.reason);
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) {
        cancel();
        return;
      }
      worker.once("message", (valid: unknown) => {
        if (valid === true) resolve();
        else reject(failure(valid === false ? "INVALID_INPUT" : "UNAVAILABLE"));
      });
      worker.once("error", () => reject(failure("UNAVAILABLE")));
      worker.once("exit", () => reject(failure("UNAVAILABLE")));
    });
  } finally {
    if (cancel) signal.removeEventListener("abort", cancel);
    await worker.terminate();
  }
}

function endpoint(config: McpConfig): URL {
  try {
    const url = new URL(config.url);
    const loopback =
      url.hostname === "localhost" ||
      url.hostname === "[::1]" ||
      /^127\.\d+\.\d+\.\d+$/.test(url.hostname);
    if (
      config.kind !== "mcp" ||
      config.url.length > 2048 ||
      (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) ||
      url.username ||
      url.password ||
      url.hash ||
      !Array.isArray(config.allowedTools) ||
      !config.allowedTools.length ||
      config.allowedTools.length > 100 ||
      config.allowedTools.some((name) => !toolName.test(name)) ||
      new Set(config.allowedTools).size !== config.allowedTools.length
    )
      throw failure("INVALID_INPUT");
    return url;
  } catch {
    throw failure("INVALID_INPUT");
  }
}

function limits(context: CollectionContext) {
  const input = context.limits;
  if (
    Object.values(input).some(
      (value) => !Number.isSafeInteger(value) || value < 1,
    )
  )
    throw failure("INVALID_INPUT");
  return {
    timeout: Math.min(input.timeoutMs, 120_000),
    bytes: Math.min(input.maxBytes, 1_048_576),
    scan: Math.min(input.maxScanBytes, 16_777_216),
    rows: Math.min(input.maxRows, 1000),
    pages: Math.min(input.maxFiles, 16),
  };
}

/** Bound nesting before serializing/validating attacker-controlled JSON. */
function json(value: unknown, maxBytes: number): string {
  let nodes = 0;
  const visit = (item: unknown, depth: number): void => {
    if (++nodes > 8192 || depth > 32) throw failure("LIMIT");
    if (typeof item === "string" && item.length > maxBytes)
      throw failure("LIMIT");
    if (item && typeof item === "object") {
      const prototype = Object.getPrototypeOf(item);
      if (
        !Array.isArray(item) &&
        prototype !== Object.prototype &&
        prototype !== null
      )
        throw failure("INVALID_INPUT");
      for (const part of Object.values(item)) visit(part, depth + 1);
    } else if (
      item !== null &&
      !["string", "number", "boolean"].includes(typeof item)
    )
      throw failure("INVALID_INPUT");
    if (typeof item === "number" && !Number.isFinite(item))
      throw failure("INVALID_INPUT");
  };
  visit(value, 0);
  const result = JSON.stringify(value);
  if (Buffer.byteLength(result) > maxBytes) throw failure("LIMIT");
  return result;
}

async function connected<T>(
  config: McpConfig,
  context: CollectionContext,
  perform: (
    client: Client,
    signal: AbortSignal,
    token: string | undefined,
  ) => Promise<T>,
): Promise<T> {
  const url = endpoint(config);
  const budget = limits(context);
  if (context.signal.aborted) throw failure("CANCELLED");
  let token: string | undefined;
  if (config.bearerBinding) {
    try {
      token = context.resolveSecret(config.bearerBinding);
    } catch {
      throw failure("UNAVAILABLE");
    }
    if (!token || token.length > 8192 || /[^\x21-\x7e]/.test(token))
      throw failure("UNAVAILABLE");
  }
  const controller = new AbortController();
  const cancel = () => controller.abort(failure("CANCELLED"));
  context.signal.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(
    () => controller.abort(failure("LIMIT")),
    budget.timeout,
  );
  let scanned = 0;
  const exceed = () => {
    const error = failure("LIMIT");
    controller.abort(error);
    return error;
  };
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: {
      redirect: "manual",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    },
    // Never invoke OAuth discovery, refresh, redirects, or reconnect/replay.
    redirectPolicy: "follow",
    onInsufficientScope: "throw",
    maxStepUpRetries: 0,
    reconnectionOptions: {
      maxRetries: 0,
      initialReconnectionDelay: 0,
      maxReconnectionDelay: 0,
      reconnectionDelayGrowFactor: 1,
    },
    fetch: async (input, init) => {
      const requested = new URL(
        input instanceof Request ? input.url : String(input),
      );
      if (requested.href !== url.href) throw failure("UNAVAILABLE");
      const signal = AbortSignal.any([
        controller.signal,
        ...(init?.signal ? [init.signal] : []),
      ]);
      const response = await fetch(input, {
        ...init,
        redirect: "manual",
        signal,
      });
      if (
        (response.url && response.url !== url.href) ||
        (response.status >= 300 && response.status < 400)
      ) {
        await response.body?.cancel();
        throw failure("UNAVAILABLE");
      }
      // GET SSE is optional in Streamable HTTP; 405 means unsupported.
      if (response.status === 405 && init?.method === "GET") {
        await response.body?.cancel();
        return new Response(null, { status: 405 });
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw failure("UNAVAILABLE");
      }
      if (!response.body) return response;
      const reader = response.body.getReader();
      // Count decoded bytes on every stream, including notifications and SSE.
      const bounded = new ReadableStream<Uint8Array>({
        async pull(stream) {
          try {
            const next = await reader.read();
            if (next.done) {
              stream.close();
              reader.releaseLock();
              return;
            }
            scanned += next.value.byteLength;
            if (scanned > budget.scan) {
              await reader.cancel();
              stream.error(exceed());
              return;
            }
            stream.enqueue(next.value);
          } catch {
            stream.error(failure("UNAVAILABLE"));
          }
        },
        async cancel() {
          await reader.cancel().catch(() => {});
        },
      });
      return new Response(bounded, {
        status: response.status,
        headers: response.headers,
      });
    },
  });
  const client = new Client(
    { name: "investigation-readonly-source", version: "1" },
    {
      capabilities: {},
      enforceStrictCapabilities: true,
      versionNegotiation: { mode: "legacy" },
    },
  );
  // Backend details stay inside this adapter; no SDK errors are logged.
  client.onerror = () => {};
  let stop: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    stop = () => reject(controller.signal.reason);
    controller.signal.addEventListener("abort", stop, { once: true });
    if (controller.signal.aborted) stop();
  });
  try {
    return await Promise.race([
      (async () => {
        await client.connect(transport, {
          signal: controller.signal,
          timeout: budget.timeout,
        });
        if (!client.getServerCapabilities()?.tools)
          throw failure("UNAVAILABLE");
        return perform(client, controller.signal, token);
      })(),
      aborted,
    ]);
  } catch (error) {
    if (context.signal.aborted) throw failure("CANCELLED");
    if (
      controller.signal.aborted &&
      controller.signal.reason instanceof SourceError
    )
      throw controller.signal.reason;
    if (error instanceof SourceError) throw error;
    throw failure("UNAVAILABLE");
  } finally {
    clearTimeout(timer);
    context.signal.removeEventListener("abort", cancel);
    if (stop) controller.signal.removeEventListener("abort", stop);
    controller.abort();
    await client.close().catch(() => {});
  }
}

async function catalog(
  client: Client,
  config: McpConfig,
  context: CollectionContext,
  signal: AbortSignal,
): Promise<Tool[]> {
  const budget = limits(context);
  const allowed = new Set(config.allowedTools);
  const seen = new Set<string>();
  const cursors = new Set<string>();
  const selected: Tool[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < budget.pages; page++) {
    // An explicit request avoids automatic aggregation, cache refetch and retry.
    const result = await client.request(
      { method: "tools/list", params: cursor ? { cursor } : {} },
      { signal, timeout: budget.timeout },
    );
    for (const tool of result.tools) {
      if (seen.has(tool.name)) throw failure("UNAVAILABLE");
      seen.add(tool.name);
      if (seen.size > budget.rows) throw failure("LIMIT");
      // Annotations alone never establish read-only authorization.
      if (
        !allowed.has(tool.name) ||
        tool.annotations?.destructiveHint === true ||
        tool.annotations?.readOnlyHint === false
      )
        continue;
      json(tool.inputSchema, Math.min(budget.scan, 65536));
      selected.push(tool);
    }
    if (!result.nextCursor) return selected;
    if (result.nextCursor.length > 2048 || cursors.has(result.nextCursor))
      throw failure("LIMIT");
    cursors.add(result.nextCursor);
    cursor = result.nextCursor;
  }
  throw failure("LIMIT");
}

function extract(
  result: CallToolResult,
  context: CollectionContext,
  token?: string,
) {
  if (result.isError) throw failure("UNAVAILABLE");
  const budget = limits(context);
  if (result.content.length > budget.rows) throw failure("LIMIT");
  const parts: string[] = [];
  let omitted = false;
  for (const item of result.content) {
    if (item.type === "text") parts.push(item.text);
    else omitted = true;
  }
  if (result.structuredContent !== undefined)
    parts.push(json(result.structuredContent, budget.scan));
  if (!parts.length) throw failure("UNAVAILABLE");
  const text = parts.join("\n");
  const safe = token ? text.split(token).join("[REDACTED]") : text;
  const bytes = Buffer.from(safe);
  let end = Math.min(bytes.length, budget.bytes);
  while (end < bytes.length && end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return {
    text: bytes.subarray(0, end).toString("utf8"),
    truncated: omitted || end < bytes.length,
  };
}

export const mcpAdapter: SourceAdapter<McpConfig> = {
  async check(config, context) {
    return connected(config, context, async (client, signal, token) => {
      const tools = (await catalog(client, config, context, signal)).map(
        ({ name, inputSchema }) => ({ name, inputSchema }),
      );
      const info = {
        ready: tools.length > 0,
        capabilities: ["read-only-tools"],
        tools,
      };
      const serialized = json(info, limits(context).bytes);
      if (token && serialized.includes(token)) throw failure("UNAVAILABLE");
      return info;
    });
  },
  async collect(config, request, context) {
    endpoint(config);
    if (request.kind !== "mcp") throw failure("INVALID_INPUT");
    if (!config.allowedTools.includes(request.tool)) throw failure("FORBIDDEN");
    if (
      !request.arguments ||
      typeof request.arguments !== "object" ||
      Array.isArray(request.arguments)
    )
      throw failure("INVALID_INPUT");
    const args: Record<string, unknown> = JSON.parse(
      json(request.arguments, Math.min(limits(context).bytes, 65536)),
    );
    return connected(config, context, async (client, signal, token) => {
      const tool = (await catalog(client, config, context, signal)).find(
        (entry) => entry.name === request.tool,
      );
      if (!tool) throw failure("FORBIDDEN");
      // SDK validator supports 2020-12/2019-09/draft-07 and never fetches references.
      await validateArguments(tool.inputSchema, args, signal);
      const result = await client.callTool(
        { name: tool.name, arguments: args },
        {
          signal,
          timeout: limits(context).timeout,
          // Explicit definition also disables SDK header-mismatch refetch/retry.
          toolDefinition: { name: tool.name, inputSchema: tool.inputSchema },
        },
      );
      return {
        ...extract(result, context, token),
        metadata: {
          kind: "mcp",
          tool: tool.name,
          transport: "streamable-http",
        },
      };
    });
  },
};
