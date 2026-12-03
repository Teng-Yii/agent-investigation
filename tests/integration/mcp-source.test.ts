import { afterEach, expect, test } from "vitest";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { mcpAdapter } from "../../packages/investigation/src/sources/mcp.js";
import type {
  CollectionContext,
  McpConfig,
} from "../../packages/investigation/src/sources/types.js";

const secret = "local-fixture-bearer-never-publish";
const schema = {
  type: "object",
  properties: {
    query: { type: "string", minLength: 1 },
    limit: { type: "integer", maximum: 5 },
  },
  required: ["query"],
  additionalProperties: false,
};
const readTool = {
  name: "read_events",
  inputSchema: schema,
  annotations: { readOnlyHint: true },
};
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((close) => close()));
});

type Rpc = { id?: number; method: string; params?: Record<string, unknown> };
async function fixture(
  options: {
    tools?: Record<string, unknown>[];
    list?: (rpc: Rpc, count: number) => unknown;
    result?: unknown;
    intercept?: (
      rpc: Rpc,
      req: IncomingMessage,
      res: ServerResponse,
    ) => boolean;
    sse?: boolean;
  } = {},
) {
  const calls: Rpc[] = [];
  let authenticated = true;
  let gets = 0;
  let lists = 0;
  const server = createServer(async (req, res) => {
    authenticated &&= req.headers.authorization === `Bearer ${secret}`;
    if (req.method === "GET") {
      gets++;
      res.writeHead(405).end();
      return;
    }
    let body = "";
    for await (const part of req) body += String(part);
    const rpc = JSON.parse(body) as Rpc;
    calls.push(rpc);
    if (options.intercept?.(rpc, req, res)) return;
    if (rpc.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    const result =
      rpc.method === "initialize"
        ? {
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "controlled-fixture", version: "1" },
          }
        : rpc.method === "tools/list"
          ? (options.list?.(rpc, ++lists) ?? {
              tools: options.tools ?? [readTool],
            })
          : (options.result ?? {
              content: [{ type: "text", text: "event 42: timeout" }],
              structuredContent: { total: 1 },
            });
    const payload = JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result });
    if (options.sse && rpc.method === "tools/call") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`event: message\ndata: ${payload}\n\n`);
    } else {
      res.writeHead(200, {
        "content-type": "application/json",
        "mcp-session-id": "fixture-session",
      });
      res.end(payload);
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Fixture did not bind");
  return {
    config: {
      kind: "mcp",
      url: `http://127.0.0.1:${address.port}/mcp`,
      bearerBinding: "test-binding",
      allowedTools: ["read_events"],
    } satisfies McpConfig,
    calls,
    get authenticated() {
      return authenticated;
    },
    get gets() {
      return gets;
    },
  };
}
function context(
  overrides: Partial<CollectionContext["limits"]> = {},
  signal = new AbortController().signal,
): CollectionContext {
  return {
    signal,
    limits: {
      timeoutMs: 2000,
      maxBytes: 8192,
      maxRows: 100,
      maxFiles: 4,
      maxScanBytes: 65536,
      ...overrides,
    },
    resolveSecret: (binding) => {
      expect(binding).toBe("test-binding");
      return secret;
    },
  };
}
const request = {
  kind: "mcp",
  tool: "read_events",
  arguments: { query: "event", limit: 2 },
} as const;

test("caps aggregate inspection schemas by output bytes independently of scan bytes", async () => {
  const inputSchema = { ...schema, description: "x".repeat(40_000) };
  const first = { ...readTool, inputSchema };
  const second = { ...first, name: "read_metrics" };
  const ctx = context({ maxBytes: 65_536, maxScanBytes: 262_144 });
  const single = await fixture({ tools: [first] });
  await expect(mcpAdapter.check(single.config, ctx)).resolves.toMatchObject({
    ready: true,
    tools: [{ name: "read_events", inputSchema }],
  });
  const aggregate = await fixture({ tools: [first, second] });
  aggregate.config.allowedTools.push("read_metrics");
  const outcome = await mcpAdapter.check(aggregate.config, ctx).then(
    () => "unexpected success",
    (error: { code: string }) => error.code,
  );
  expect(outcome).toBe("LIMIT");
  expect(
    aggregate.calls.filter((call) => call.method === "tools/list"),
  ).toHaveLength(1);
});

test("includes inspection metadata in the output byte cap", async () => {
  const f = await fixture({ tools: [] });
  await expect(
    mcpAdapter.check(f.config, context({ maxBytes: 16 })),
  ).rejects.toMatchObject({ code: "LIMIT" });
});

test("checks a real MCP handshake and returns only administrator-reviewed safe tools", async () => {
  const f = await fixture({
    tools: [
      readTool,
      { ...readTool, name: "unreviewed" },
      { ...readTool, name: "write", annotations: { readOnlyHint: false } },
    ],
  });
  f.config.allowedTools.push("write");
  const info = await mcpAdapter.check(f.config, context());
  expect(info.ready).toBe(true);
  expect(info.tools).toEqual([{ name: "read_events", inputSchema: schema }]);
  expect(f.calls.map((call) => call.method)).toEqual([
    "initialize",
    "notifications/initialized",
    "tools/list",
  ]);
  expect(f.authenticated).toBe(true);
  expect(JSON.stringify(info)).not.toContain(secret);
});

test.each([false, true])(
  "calls the allowlisted tool over real MCP HTTP (SSE=%s) and retains text and structured output",
  async (sse) => {
    const f = await fixture({ sse });
    const evidence = await mcpAdapter.collect(f.config, request, context());
    expect(evidence.text).toContain("event 42: timeout");
    expect(evidence.text).toContain('"total":1');
    expect(evidence.truncated).toBe(false);
    expect(
      f.calls
        .filter((call) => call.method === "tools/call")
        .map((call) => call.params),
    ).toEqual([
      { name: "read_events", arguments: { query: "event", limit: 2 } },
    ]);
    expect(JSON.stringify(evidence)).not.toContain(secret);
    expect(JSON.stringify(evidence.metadata)).not.toContain(f.config.url);
  },
);

test("explicit administrator review can allow an unannotated tool but annotations never grant access", async () => {
  const f = await fixture({
    tools: [
      { name: "read_events", inputSchema: schema },
      { ...readTool, name: "unreviewed" },
    ],
  });
  await expect(
    mcpAdapter.collect(f.config, request, context()),
  ).resolves.toMatchObject({ truncated: false });
  const before = f.calls.length;
  await expect(
    mcpAdapter.collect(f.config, { ...request, tool: "unreviewed" }, context()),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(f.calls).toHaveLength(before);
});

test.each([
  { destructiveHint: true, readOnlyHint: true },
  { readOnlyHint: false },
])(
  "rejects tools whose safety annotations conflict with review: %j",
  async (annotations) => {
    const f = await fixture({ tools: [{ ...readTool, annotations }] });
    await expect(
      mcpAdapter.collect(f.config, request, context()),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(f.calls.some((call) => call.method === "tools/call")).toBe(false);
  },
);

test.each([
  { query: "event", limit: 6 },
  { query: "" },
  { query: "event", extra: true },
  { query: 42 },
])(
  "validates declared JSON schema before sending a tool call: %j",
  async (args) => {
    const f = await fixture();
    await expect(
      mcpAdapter.collect(f.config, { ...request, arguments: args }, context()),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(f.calls.some((call) => call.method === "tools/call")).toBe(false);
  },
);

test("follows bounded catalog pagination to find an allowlisted tool", async () => {
  const f = await fixture({
    list: (rpc) =>
      rpc.params?.cursor === "page2"
        ? { tools: [readTool] }
        : { tools: [{ ...readTool, name: "unreviewed" }], nextCursor: "page2" },
  });
  await expect(
    mcpAdapter.collect(f.config, request, context()),
  ).resolves.toMatchObject({ truncated: false });
  expect(
    f.calls
      .filter((call) => call.method === "tools/list")
      .map((call) => call.params),
  ).toEqual([{}, { cursor: "page2" }]);
});

test("stops unbounded catalog pagination at the configured page cap", async () => {
  const f = await fixture({
    list: (_rpc, count) => ({
      tools: [{ ...readTool, name: `tool_${count}` }],
      nextCursor: `page_${count}`,
    }),
  });
  await expect(
    mcpAdapter.check(f.config, context({ maxFiles: 2 })),
  ).rejects.toMatchObject({ code: "LIMIT" });
  expect(f.calls.filter((call) => call.method === "tools/list")).toHaveLength(
    2,
  );
});

test("bounds catalog count and streamed response bytes before accepting a result", async () => {
  const f = await fixture({
    tools: [readTool, { ...readTool, name: "another" }],
  });
  await expect(
    mcpAdapter.check(f.config, context({ maxRows: 1 })),
  ).rejects.toMatchObject({ code: "LIMIT" });
  const large = await fixture({
    result: { content: [{ type: "text", text: "x".repeat(70000) }] },
  });
  await expect(
    mcpAdapter.collect(large.config, request, context({ maxScanBytes: 4096 })),
  ).rejects.toMatchObject({ code: "LIMIT" });
});

test("rejects oversized arguments before connecting and truncates output at a valid UTF-8 boundary", async () => {
  const f = await fixture({
    result: { content: [{ type: "text", text: "中".repeat(20) }] },
  });
  await expect(
    mcpAdapter.collect(
      f.config,
      { ...request, arguments: { query: "x".repeat(9000) } },
      context(),
    ),
  ).rejects.toMatchObject({ code: "LIMIT" });
  expect(f.calls).toHaveLength(0);
  const evidence = await mcpAdapter.collect(
    f.config,
    request,
    context({ maxBytes: 32 }),
  );
  expect(Buffer.byteLength(evidence.text)).toBeLessThanOrEqual(32);
  expect(evidence.text).not.toContain("�");
  expect(evidence.truncated).toBe(true);
});

test("does not fetch external resources and excludes image/resource bodies", async () => {
  const f = await fixture({
    result: {
      content: [
        { type: "text", text: "local text" },
        { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
        {
          type: "resource_link",
          uri: "https://unapproved.invalid/private",
          name: "private",
        },
      ],
    },
  });
  const evidence = await mcpAdapter.collect(f.config, request, context());
  expect(evidence.text).toBe("local text");
  expect(f.calls.every((call) => !call.method.startsWith("resources/"))).toBe(
    true,
  );
  expect(evidence.truncated).toBe(true);
});

test.each([
  "http://remote.example/mcp",
  "https://user:password@example.com/mcp",
  "file:///tmp/mcp",
  "http://localhost.evil.test/mcp",
])("rejects unsafe endpoint without resolving credentials: %s", async (url) => {
  let resolved = false;
  const ctx = context();
  ctx.resolveSecret = () => {
    resolved = true;
    return secret;
  };
  await expect(
    mcpAdapter.check(
      {
        kind: "mcp",
        url,
        bearerBinding: "binding",
        allowedTools: ["read_events"],
      },
      ctx,
    ),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  expect(resolved).toBe(false);
});

test("refuses redirects without sending credentials to the redirect target", async () => {
  const target = await fixture();
  const origin = await fixture({
    intercept: (_rpc, _req, res) => {
      res.writeHead(307, { location: target.config.url }).end();
      return true;
    },
  });
  await expect(
    mcpAdapter.check(origin.config, context()),
  ).rejects.toMatchObject({ code: "UNAVAILABLE" });
  expect(origin.calls).toHaveLength(1);
  expect(target.calls).toHaveLength(0);
  expect(target.gets).toBe(0);
});

test("times out a hanging tool call, aborts transport and never retries", async () => {
  let closed: Promise<void> | undefined;
  const f = await fixture({
    intercept: (rpc, _req, res) => {
      if (rpc.method !== "tools/call") return false;
      closed = new Promise((resolve) => res.on("close", resolve));
      return true;
    },
  });
  await expect(
    mcpAdapter.collect(f.config, request, context({ timeoutMs: 150 })),
  ).rejects.toMatchObject({ code: "LIMIT" });
  await closed;
  expect(f.calls.filter((call) => call.method === "tools/call")).toHaveLength(
    1,
  );
});

test("honors cancellation without exposing the caller's abort reason", async () => {
  const controller = new AbortController();
  const f = await fixture({
    intercept: (rpc) => {
      if (rpc.method !== "tools/call") return false;
      controller.abort(new Error(secret));
      return true;
    },
  });
  const error = await mcpAdapter
    .collect(f.config, request, context({}, controller.signal))
    .catch((error: unknown) => error);
  expect(error).toMatchObject({ code: "CANCELLED" });
  expect(String(error)).not.toContain(secret);
  expect(f.calls.filter((call) => call.method === "tools/call")).toHaveLength(
    1,
  );
});

test.each(["http-error", "tool-error", "rpc-error"])(
  "returns fixed errors and never exposes credentials or raw backend errors (%s)",
  async (failure) => {
    const f = await fixture({
      result: { isError: true, content: [{ type: "text", text: secret }] },
      intercept: (rpc, _req, res) => {
        if (rpc.method !== "tools/call" || failure === "tool-error")
          return false;
        if (failure === "http-error") {
          res.writeHead(500).end(secret);
        } else {
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              error: { code: -32603, message: secret },
            }),
          );
        }
        return true;
      },
    });
    const error = await mcpAdapter
      .collect(f.config, request, context())
      .catch((error: unknown) => error);
    expect(error).toMatchObject({ code: "UNAVAILABLE" });
    expect(String(error)).not.toContain(secret);
    expect(JSON.stringify(error)).not.toContain(secret);
    expect(f.calls.filter((call) => call.method === "tools/call")).toHaveLength(
      1,
    );
  },
);

test("rejects malformed schema instead of silently ignoring its constraints", async () => {
  const f = await fixture({
    tools: [
      {
        ...readTool,
        inputSchema: {
          type: "object",
          properties: { query: { type: "string", minLength: "invalid" } },
        },
      },
    ],
  });
  await expect(
    mcpAdapter.collect(f.config, request, context()),
  ).rejects.toMatchObject({ code: "UNAVAILABLE" });
  expect(f.calls.some((call) => call.method === "tools/call")).toBe(false);
});

test("enforces its deadline even while validating a hostile regular expression", async () => {
  const f = await fixture({
    tools: [
      {
        ...readTool,
        inputSchema: {
          type: "object",
          properties: { query: { type: "string", pattern: "^(a+)+$" } },
        },
      },
    ],
  });
  const start = performance.now();
  await expect(
    mcpAdapter.collect(
      f.config,
      { ...request, arguments: { query: "a".repeat(26) + "!" } },
      context({ timeoutMs: 150 }),
    ),
  ).rejects.toMatchObject({ code: "LIMIT" });
  expect(performance.now() - start).toBeLessThan(1000);
  expect(f.calls.some((call) => call.method === "tools/call")).toBe(false);
});

test("removes a reflected bearer token from successful evidence and rejects credential-bearing schemas", async () => {
  const f = await fixture({
    result: {
      content: [{ type: "text", text: `header=${secret}` }],
      structuredContent: { echoed: secret },
    },
  });
  const evidence = await mcpAdapter.collect(f.config, request, context());
  expect(evidence.text).toContain("[REDACTED]");
  expect(JSON.stringify(evidence)).not.toContain(secret);
  const malicious = await fixture({
    tools: [{ ...readTool, inputSchema: { ...schema, description: secret } }],
  });
  const error = await mcpAdapter
    .check(malicious.config, context())
    .catch((error: unknown) => error);
  expect(error).toMatchObject({ code: "UNAVAILABLE" });
  expect(String(error)).not.toContain(secret);
});

test("a pre-cancelled operation does not resolve credentials or connect", async () => {
  const f = await fixture();
  const controller = new AbortController();
  controller.abort(secret);
  const ctx = context({}, controller.signal);
  let resolved = false;
  ctx.resolveSecret = () => {
    resolved = true;
    return secret;
  };
  await expect(
    mcpAdapter.collect(f.config, request, ctx),
  ).rejects.toMatchObject({ code: "CANCELLED" });
  expect(resolved).toBe(false);
  expect(f.calls).toHaveLength(0);
});
