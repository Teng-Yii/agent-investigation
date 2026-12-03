import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

// Minimal stateless Streamable HTTP source. The caller cannot choose the target,
// path, method, headers, files, credentials, or returned fields.
export async function startHealthMcp({ port = 4341, targetPort = 4330 } = {}) {
  if (
    !Number.isInteger(port) ||
    port < 0 ||
    port > 65535 ||
    !Number.isInteger(targetPort) ||
    targetPort < 1 ||
    targetPort > 65535
  )
    throw Error("Invalid loopback port");
  const target = `http://127.0.0.1:${targetPort}/health`;
  const tool = {
    name: "read_service_health",
    description:
      "Read the actual local workbench /health response. No model call, database write, or repair is performed.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  };
  let active = 0;
  let origin;
  const json = (res, status, body) => {
    res.writeHead(status, {
      "content-type": "application/json",
      "cache-control": "no-store",
    });
    res.end(JSON.stringify(body));
  };
  const server = createServer(async (req, res) => {
    if (
      req.headers.host !== new URL(origin).host ||
      (req.headers.origin && req.headers.origin !== origin)
    ) {
      res.writeHead(403).end();
      return;
    }
    if (req.url !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST" }).end();
      return;
    }
    if (!req.headers["content-type"]?.startsWith("application/json")) {
      res.writeHead(415).end();
      return;
    }
    if (active >= 8) {
      res.writeHead(429).end();
      return;
    }
    active++;
    let id = null;
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 8192) {
          res.writeHead(413).end();
          return;
        }
        chunks.push(chunk);
      }
      const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (
        !rpc ||
        Array.isArray(rpc) ||
        rpc.jsonrpc !== "2.0" ||
        typeof rpc.method !== "string"
      )
        throw Error("Invalid request");
      if (rpc.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      if (typeof rpc.id !== "string" && typeof rpc.id !== "number")
        throw Error("Invalid id");
      id = rpc.id;
      const result = (value) =>
        json(res, 200, { jsonrpc: "2.0", id, result: value });
      const error = (code, message) =>
        json(res, 200, { jsonrpc: "2.0", id, error: { code, message } });
      if (rpc.method === "initialize") {
        const version = rpc.params?.protocolVersion;
        result({
          protocolVersion: [
            "2024-11-05",
            "2025-03-26",
            "2025-06-18",
            "2025-11-25",
          ].includes(version)
            ? version
            : "2025-11-25",
          capabilities: { tools: {} },
          serverInfo: { name: "local-workbench-health", version: "1.0.0" },
        });
      } else if (rpc.method === "ping") result({});
      else if (rpc.method === "tools/list") result({ tools: [tool] });
      else if (rpc.method === "tools/call") {
        const args = rpc.params?.arguments ?? {};
        if (
          rpc.params?.name !== tool.name ||
          !args ||
          typeof args !== "object" ||
          Array.isArray(args) ||
          Object.keys(args).length
        ) {
          error(
            -32602,
            "Only read_service_health with empty arguments is allowed",
          );
          return;
        }
        try {
          const response = await fetch(target, {
            method: "GET",
            redirect: "error",
            signal: AbortSignal.timeout(3000),
          });
          if (!response.ok) {
            await response.body?.cancel();
            throw Error("Health unavailable");
          }
          const reader = response.body.getReader();
          let size = 0;
          const data = [];
          try {
            while (true) {
              const { value, done } = await reader.read();
              if (done) break;
              size += value.byteLength;
              if (size > 4096) throw Error("Health response too large");
              data.push(Buffer.from(value));
            }
          } finally {
            await reader.cancel();
          }
          const health = JSON.parse(Buffer.concat(data).toString("utf8"));
          if (
            typeof health.ready !== "boolean" ||
            health.mode !== "team" ||
            !["manual", "demo", "real"].includes(health.modelMode)
          )
            throw Error("Unexpected health response");
          result({
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  source: target,
                  capturedAt: new Date().toISOString(),
                  ready: health.ready,
                  mode: health.mode,
                  modelMode: health.modelMode,
                }),
              },
            ],
          });
        } catch {
          result({
            isError: true,
            content: [
              {
                type: "text",
                text: "Local workbench health could not be read; no success result is available.",
              },
            ],
          });
        }
      } else error(-32601, "Method not found");
    } catch {
      if (!res.headersSent)
        json(res, 400, {
          jsonrpc: "2.0",
          id,
          error: { code: -32600, message: "Invalid request" },
        });
    } finally {
      active--;
    }
  });
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  origin = `http://127.0.0.1:${server.address().port}`;
  return {
    url: origin + "/mcp",
    close: async () => {
      server.closeAllConnections();
      await new Promise((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve())),
      );
    },
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const app = await startHealthMcp({
    port: Number(process.env.HEALTH_MCP_PORT ?? 4341),
    targetPort: Number(process.env.HEALTH_TARGET_PORT ?? 4330),
  });
  console.log("Read-only local health MCP: " + app.url);
  for (const signal of ["SIGINT", "SIGTERM"])
    process.once(signal, async () => {
      await app.close();
      process.exit(0);
    });
}
