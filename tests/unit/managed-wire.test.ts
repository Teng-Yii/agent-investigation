import { readFileSync } from "node:fs";
import { expect, test, vi } from "vitest";
import {
  parseManagedCatalog,
  routeSelection,
} from "../../packages/investigation/src/provider/catalog";
import {
  endpoint,
  managedFetch,
  routeHeader,
  verifiedManagedChunks,
} from "../../packages/investigation/src/provider/managed-wire";
import { authoritativeStream } from "../../packages/investigation/src/provider/managed-usage";
import { ClaudeCodeAdapter } from "../../packages/investigation/src/provider/managed-claude-code";
const catalog = parseManagedCatalog(
  JSON.parse(readFileSync("examples/models/installer.json", "utf8")),
);
const gpt = catalog.routes.find((r) => r.id === "gpt")!;
const provider = routeSelection(gpt).provider;
const stream = (value: string) => new Response(value).body!;
const dump = async (
  data: string,
  format: "anthropic-messages" | "chat-completions" | "openai-responses",
  price?: typeof gpt.price,
) => {
  const received: unknown[] = [];
  await new Response(
    authoritativeStream(stream(data), format, (u) => received.push(u), price),
  ).text();
  return received;
};
const frame = (event: unknown) => "data: " + JSON.stringify(event) + "\n\n";
test.each([
  "chat-completions",
  "openai-responses",
  "anthropic-messages",
] as const)(
  "truncated or missing usage never settles a %s reply",
  async (fmt) => {
    const incomplete =
      fmt === "chat-completions"
        ? 'data: {"choices":[{"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
        : fmt === "openai-responses"
          ? frame({ type: "response.completed", response: {} })
          : frame({ type: "message_stop" });
    await expect(dump(incomplete, fmt)).rejects.toThrow(/用量/);
    await expect(dump(": empty stream\n\n", fmt)).rejects.toThrow(/用量/);
  },
);
test("rejects inconsistent counters or missing discounted categories and preserves hour-long cache writes", async () => {
  const response = (usage: unknown) =>
    frame({ type: "response.completed", response: { usage } });
  await expect(
    dump(
      response({
        input_tokens: 2,
        output_tokens: 1,
        input_tokens_details: { cached_tokens: 3 },
      }),
      "openai-responses",
    ),
  ).rejects.toThrow();
  await expect(
    dump(
      response({ input_tokens: 2, output_tokens: 1 }),
      "openai-responses",
      gpt.price,
    ),
  ).rejects.toThrow();
  const input = {
    input_tokens: 9,
    cache_read_input_tokens: 1,
    cache_creation_input_tokens: 5,
    cache_creation: { ephemeral_1h_input_tokens: 3 },
  };
  const events =
    frame({ type: "message_start", message: { usage: input } }) +
    frame({
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 12 },
    }) +
    frame({ type: "message_stop" });
  expect(await dump(events, "anthropic-messages")).toEqual([
    {
      inputTokens: 9,
      outputTokens: 12,
      cacheReadTokens: 1,
      cacheWriteTokens: 5,
      cacheWrite1hTokens: 3,
    },
  ]);
});
test("raw managed requests require the matching scoped permit and refuse a second HTTP dispatch", async () => {
  const transport = vi.fn(
    async () =>
      new Response(
        frame({
          type: "response.completed",
          response: {
            usage: {
              input_tokens: 2,
              input_tokens_details: { cached_tokens: 1 },
              output_tokens: 3,
            },
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  );
  const guarded = managedFetch([gpt], transport),
    send = () =>
      guarded(endpoint(gpt), {
        method: "POST",
        headers: { [routeHeader]: provider },
      });
  await expect(send()).rejects.toThrow(/预留/);
  expect(transport).not.toHaveBeenCalled();
  const result = verifiedManagedChunks(provider, async function* () {
    await expect(
      guarded("https://example.invalid/responses", {
        method: "POST",
        headers: { [routeHeader]: provider },
      }),
    ).rejects.toThrow(/地址/);
    await (await send()).text();
    await expect(send()).rejects.toThrow(/已派发/);
    yield { type: "usage", usage: { inputTokens: 0, outputTokens: 0 } };
  });
  expect(await Array.fromAsync(result)).toEqual([
    {
      type: "usage",
      usage: { inputTokens: 1, cacheReadTokens: 1, outputTokens: 3 },
    },
  ]);
  expect(transport).toHaveBeenCalledTimes(1);
});
test("Claude Code cannot start its relay without a metered context", async () => {
  const route = catalog.routes.find((r) => r.id === "claude-code")!;
  vi.stubEnv("MANAGED_FIXTURE_API_KEY", "fixture-only");
  try {
    const adapter = new ClaudeCodeAdapter({
      ...route,
      credentialEnv: "MANAGED_FIXTURE_API_KEY",
    });
    const req = { ...routeSelection(route), messages: [], maxTokens: 2048 };
    await expect(Array.fromAsync(adapter.stream(req))).rejects.toThrow(/预留/);
  } finally {
    vi.unstubAllEnvs();
  }
});
