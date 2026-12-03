import { createServer } from "node:http";
export async function sourceMcpFixture(options = {}) {
  const calls = [];
  let failNext = false;
  const server = createServer(async (req, res) => {
    if (
      options.token &&
      req.headers.authorization !== `Bearer ${options.token}`
    ) {
      res.writeHead(401).end();
      return;
    }
    if (req.method === "GET") {
      res.writeHead(405).end();
      return;
    }
    if (req.method === "DELETE") {
      res.writeHead(200).end();
      return;
    }
    let raw = "";
    for await (const b of req) raw += b;
    const rpc = JSON.parse(raw);
    if (rpc.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    let result;
    if (rpc.method === "initialize")
      result = {
        protocolVersion: "2025-11-25",
        capabilities: { tools: {} },
        serverInfo: { name: "controlled-source-fixture", version: "1" },
      };
    else if (rpc.method === "tools/list")
      result = {
        tools: [
          {
            name: "read_events",
            description: "Read synthetic request events.",
            inputSchema: {
              type: "object",
              properties: { query: { type: "string" } },
              required: ["query"],
              additionalProperties: false,
            },
            annotations: { readOnlyHint: true },
          },
          {
            name: "delete_events",
            inputSchema: { type: "object" },
            annotations: { destructiveHint: true },
          },
        ],
      };
    else if (rpc.method === "tools/call") {
      calls.push(rpc.params);
      if (failNext) {
        failNext = false;
        result = {
          isError: true,
          content: [{ type: "text", text: "controlled transient failure" }],
        };
      } else
        result = {
          content: [
            {
              type: "text",
              text:
                "request=" +
                rpc.params.arguments.query +
                " status=504\npassword=fixture-hidden\nemail=fixture@example.test",
            },
          ],
        };
    } else {
      res.writeHead(400).end();
      return;
    }
    res.writeHead(200, {
      "content-type": "application/json",
      "mcp-session-id": "source-fixture",
    });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    url: "http://127.0.0.1:" + server.address().port + "/mcp",
    calls,
    failNext: () => {
      failNext = true;
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve())),
      );
    },
  };
}
