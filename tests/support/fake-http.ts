import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
export async function startFakeHttp(failFirst: boolean | "disconnect" = false) {
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const data = JSON.parse(body || "{}");
    requests.push({ path: req.url, body: data });
    if (failFirst === "disconnect" && requests.length === 1) {
      req.socket.destroy();
      return;
    }
    if (failFirst && requests.length === 1) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          type: "error",
          error: { type: "api_error", message: "fixture retry" },
        }),
      );
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (type: string, data: object) =>
      res.write(
        `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`,
      );
    send("message_start", {
      message: {
        id: "msg_fixture",
        type: "message",
        role: "assistant",
        model: data.model,
        content: [],
        stop_reason: null,
        usage: { input_tokens: 10, output_tokens: 0 },
      },
    });
    send("content_block_start", {
      index: 0,
      content_block: { type: "text", text: "" },
    });
    send("content_block_delta", {
      index: 0,
      delta: { type: "text_delta", text: "fixture-complete" },
    });
    send("content_block_stop", { index: 0 });
    send("message_delta", {
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 3 },
    });
    send("message_stop", {});
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
