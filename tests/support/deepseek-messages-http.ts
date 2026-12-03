import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
export async function startDeepSeekMessagesFixture(
  truncate = false,
  badFirstReport = false,
) {
  const requests: {
    model: string;
    tools: string[];
    maxTokens: number;
    hadFixtureCredential: boolean;
  }[] = [];
  const seen = new Set<string>();
  const repaired = new Set<string>();
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const b = JSON.parse(raw);
    const contents = b.messages.flatMap((m: any) =>
      typeof m.content === "string"
        ? [{ type: "text", text: m.content }]
        : (m.content ?? []),
    );
    const prompt = contents.find(
      (c: any) => c.type === "text" && c.text.includes("INVESTIGATION_INPUT="),
    )?.text;
    const input = JSON.parse(
      prompt.slice(
        prompt.indexOf("INVESTIGATION_INPUT=") + "INVESTIGATION_INPUT=".length,
      ),
    );
    const key = input.taskId ?? input.id;
    const first = !seen.has(key);
    seen.add(key);
    requests.push({
      model: b.model,
      tools: (b.tools ?? []).map((t: any) => t.name),
      maxTokens: b.max_tokens,
      hadFixtureCredential:
        req.headers["x-api-key"] === "fixture-only-no-real-secret" ||
        req.headers.authorization === "Bearer fixture-only-no-real-secret",
    });
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (type: string, data: any) =>
      res.write(
        `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`,
      );
    send("message_start", {
      message: {
        id: "fixture-" + requests.length,
        type: "message",
        role: "assistant",
        model: b.model,
        content: [],
        stop_reason: null,
        usage: {
          input_tokens: 999,
          cache_read_input_tokens: 888,
          output_tokens: 0,
        },
      },
    });
    const ref = input.materials[0].ref;
    if (first) {
      send("content_block_start", {
        index: 0,
        content_block: {
          type: "tool_use",
          id: "read-" + key,
          name: "material_read",
          input: {},
        },
      });
      send("content_block_delta", {
        index: 0,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(ref) },
      });
    } else {
      const text = JSON.stringify({
        facts: [
          {
            text:
              badFirstReport && !repaired.has(key)
                ? "Scope is the wrong environment and this is English."
                : "离线合成观察",
            evidence: [ref],
          },
        ],
        hypotheses: [],
        conflicts: [],
        missing: [],
        nextChecks: [],
      });
      repaired.add(key);
      send("content_block_start", {
        index: 0,
        content_block: { type: "text", text: "" },
      });
      send("content_block_delta", {
        index: 0,
        delta: { type: "text_delta", text },
      });
    }
    send("content_block_stop", { index: 0 });
    send("message_delta", {
      delta: {
        stop_reason: first ? "tool_use" : "end_turn",
        stop_sequence: null,
      },
      usage: {
        input_tokens: 10,
        cache_read_input_tokens: 20,
        cache_creation_input_tokens: 0,
        output_tokens: 3,
      },
    });
    if (!truncate) send("message_stop", {});
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
    requests,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
