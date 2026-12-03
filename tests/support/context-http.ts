import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
export async function startContextHttp(large = false) {
  const requests: any[] = [];
  let blockId: string | undefined;
  let compressed = false;
  let restored = false;
  let extraPages = 0;
  let verifiedLargeRestores = 0;
  let restoredText = "";
  const textOf = (blocks: any): string =>
    typeof blocks === "string"
      ? blocks
      : Array.isArray(blocks)
        ? blocks.map((b) => b.text ?? textOf(b.content ?? "")).join("\n")
        : "";
  const latestTool = (body: any, id?: string) => {
    for (const message of [...(body.messages ?? [])].reverse())
      for (const b of [
        ...(Array.isArray(message.content) ? message.content : []),
      ].reverse())
        if (b.type === "tool_result" && (!id || b.tool_use_id === id))
          return textOf(b.content);
    return "";
  };
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const step = requests.length + 1 - extraPages;
    const n = large && step > 3 ? step + 2 : step;
    const usage = {
      input_tokens: Math.ceil(Buffer.byteLength(raw) / 4),
      output_tokens: 3,
    };
    requests.push({ body, usage, latest: latestTool(body) });
    let name: string | undefined,
      args: any = {},
      id = "call-" + n,
      text = "CONTEXT_FIXTURE_DONE";
    let page: any;
    if (n === 10 || n === 12) {
      try {
        page = JSON.parse(latestTool(body));
      } catch {}
      if (page?.source === "compressed-history") {
        restoredText += page.content;
        if (
          page.complete &&
          restoredText.length === page.totalChars &&
          createHash("sha256").update(restoredText).digest("hex") ===
            page.sha256
        )
          verifiedLargeRestores++;
      }
    }
    if (page?.source === "compressed-history" && !page.complete) {
      extraPages++;
      name = "decompress";
      args = {
        blockId,
        full: true,
        offset: page.nextOffset,
        expectedHash: page.sha256,
      };
      id = "restore-page-" + extraPages;
    } else if (n <= 5) {
      name = "material_read";
      args = { index: n - 1 };
      id = "read-" + (n - 1);
    } else if (n === 6) {
      name = "acp_status";
      args = {
        scope: "uncompressed",
        view: "messages",
        sort: "time",
        limit: 30,
      };
      id = "status-before";
    } else if (n === 7) {
      const listing = latestTool(body, "status-before");
      const refs = [
        ...listing.matchAll(/\b(m\d+)\s+\([^)]*\)\s+material_read\b/g),
      ].map((m) => m[1]);
      const [start, end] = refs;
      if (start && end) {
        name = "compress";
        args = {
          content: JSON.stringify([
            {
              startId: start,
              endId: end,
              summary:
                "An earlier synthetic log was examined. Its precise text remains recoverable from this block. Continue the pinned timeout investigation without changing systems.",
            },
          ]),
        };
        id = "fold";
      } else text = "FIXTURE_CANNOT_LOCATE_REFS";
    } else if (n === 8) {
      const receipt = latestTool(body, "fold");
      compressed = !receipt.includes("FAILED") && /b\d+/.test(receipt);
      blockId = receipt.match(/\bb\d+\b/)?.[0];
      name = "acp_status";
      args = { scope: "compressed" };
      id = "status-after";
    } else if (n === 9 && blockId) {
      name = "decompress";
      args = { blockId, full: true };
      id = "restore";
    } else if (n === 10) {
      restored = (restoredText || latestTool(body, "restore")).includes(
        "FIXTURE_DETAIL_0",
      );
      restoredText = "";
    } else if (n === 11 && blockId) {
      name = "decompress";
      args = { blockId, full: true };
      id = "restore-again";
    } else if (n === 12) {
      restored =
        restored &&
        (restoredText || latestTool(body, "restore-again")).includes(
          "FIXTURE_DETAIL_0",
        );
    }
    Object.assign(requests.at(-1), {
      logicalStep: n,
      responseTool: name,
      responseArgs: args,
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
        model: body.model,
        content: [],
        stop_reason: null,
        usage: { input_tokens: usage.input_tokens, output_tokens: 0 },
      },
    });
    if (name) {
      send("content_block_start", {
        index: 0,
        content_block: { type: "tool_use", id, name, input: {} },
      });
      send("content_block_delta", {
        index: 0,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(args) },
      });
    } else {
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
        stop_reason: name ? "tool_use" : "end_turn",
        stop_sequence: null,
      },
      usage: { output_tokens: 3 },
    });
    send("message_stop", {});
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    result: () => ({
      compressed,
      restored,
      blockId,
      extraPages,
      verifiedLargeRestores,
    }),
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
