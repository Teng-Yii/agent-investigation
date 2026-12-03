import { afterEach, expect, test } from "vitest";
import { createServer } from "node:http";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { startHealthMcp } from "../../examples/mcp/local-health.mjs";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function setup(
  body = JSON.stringify({
    ready: true,
    mode: "team",
    modelMode: "demo",
    secret: "do-not-forward",
  }),
  status = 200,
) {
  const requests: string[] = [];
  const target = createServer((req, res) => {
    requests.push(req.method + " " + req.url);
    res.writeHead(status, { "content-type": "application/json" }).end(body);
  });
  await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
  const address = target.address() as { port: number };
  cleanup.push(async () => {
    target.closeAllConnections();
    await new Promise<void>((resolve) => target.close(() => resolve()));
  });
  const mcp = await startHealthMcp({ port: 0, targetPort: address.port });
  cleanup.push(mcp.close);
  const client = new Client({ name: "health-source-test", version: "1" });
  cleanup.push(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(mcp.url)));
  return { client, mcp, requests };
}

test("MCP advertises one read-only tool and collects the live GET response", async () => {
  const { client, requests } = await setup();
  const catalog = await client.listTools();
  expect(catalog.tools.map((t) => t.name)).toEqual(["read_service_health"]);
  expect(catalog.tools[0].annotations).toMatchObject({
    readOnlyHint: true,
    destructiveHint: false,
  });
  const result = await client.callTool({
    name: "read_service_health",
    arguments: {},
  });
  expect(result.isError).not.toBe(true);
  const text = JSON.stringify(result);
  expect(text).toContain("demo");
  expect(text).not.toContain("do-not-forward");
  expect(requests).toEqual(["GET /health"]);
});

test("unknown tools and caller-selected destinations cannot make outbound requests", async () => {
  const { client, requests, mcp } = await setup();
  await expect(
    client.callTool({ name: "write_data", arguments: {} }),
  ).rejects.toThrow();
  await expect(
    client.callTool({
      name: "read_service_health",
      arguments: { url: "http://example.com" },
    }),
  ).rejects.toThrow();
  const response = await fetch(mcp.url, {
    method: "POST",
    headers: {
      origin: "https://foreign.example",
      "content-type": "application/json",
    },
    body: "{}",
  });
  expect(response.status).toBe(403);
  expect(requests).toEqual([]);
});

test.each([
  [503, "sensitive backend failure"],
  [200, "x".repeat(5000)],
  [200, "not-json"],
])(
  "failed or oversized health response is not reported as success (%s)",
  async (status, body) => {
    const { client, requests } = await setup(body, status);
    const result = await client.callTool({
      name: "read_service_health",
      arguments: {},
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain(body);
    expect(requests).toEqual(["GET /health"]);
  },
);
