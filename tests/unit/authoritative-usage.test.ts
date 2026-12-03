import { afterEach, expect, test, vi } from "vitest";
import {
  DeepSeekAdapter,
  resolveAdapterOptions,
} from "@deepseek-ai/dsh-llm-deepseek";
import { MessageId } from "@deepseek-ai/dsh-llm";
import { authoritativeMessagesFetch } from "../../packages/investigation/src/provider/messages-usage";
import { MeteredProvider } from "../../packages/investigation/src/runtime/metered-provider";
import type { BudgetLedger } from "../../packages/investigation/src/budget/ledger";

const endpoint = "https://fixture.invalid/anthropic/v1/messages";
const request = {
  attemptId: "fixture",
  scope: { investigationId: "fixture" },
  kind: "investigation" as const,
  selection: { provider: "fixture", model: "deepseek-flash" },
  messages: [],
  maxOutputTokens: 100,
};
const prices = {
  version: "fixture",
  environment: "test" as const,
  currency: "CNY",
  unitScale: 6,
  source: "synthetic fixture",
  capturedAt: "2026-11-12",
  models: {
    "fixture:deepseek-flash": {
      maxInputTokens: 1000,
      maxOutputTokens: 100,
      inputRate: "1000000",
      outputRate: "2000000",
      cacheReadRate: "1000000",
      cacheWriteRate: "1000000",
      reasoningIncludedInOutput: true,
    },
  },
};
function expectedFixedPriceReceipt(peakUnits: string) {
  return {
    basis: "fixed",
    rates: {
      inputRate: "1000000",
      outputRate: "2000000",
      cacheReadRate: "1000000",
      cacheWriteRate: "1000000",
    },
    peakUnits,
    finishedAt: expect.stringMatching(
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/,
    ),
  };
}
function events(
  finalUsage: unknown,
  startUsage: unknown = { input_tokens: 10, output_tokens: 0 },
) {
  return [
    {
      type: "message_start",
      message: {
        id: "fixture",
        role: "assistant",
        model: "deepseek-flash",
        content: [],
        usage: startUsage,
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "fixture output" },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: finalUsage,
    },
    { type: "message_stop" },
  ];
}
function setup(
  wireEvents: unknown[],
  options: { fragment?: boolean; signal?: AbortSignal } = {},
) {
  const bytes = new TextEncoder().encode(
    wireEvents
      .map(
        (event: any) =>
          `event: ${event.type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`,
      )
      .join(""),
  );
  let offset = 0;
  const source = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset === bytes.length) {
        controller.close();
        return;
      }
      const end = options.fragment
        ? Math.min(offset + 7, bytes.length)
        : bytes.length;
      controller.enqueue(bytes.slice(offset, end));
      offset = end;
    },
  });
  const transport = vi.fn(async (input: any) => {
    expect(String(input)).toBe(endpoint);
    return new Response(source, {
      headers: { "content-type": "text/event-stream" },
    });
  });
  vi.stubGlobal("fetch", authoritativeMessagesFetch(transport));
  const adapterOptions = resolveAdapterOptions({
    baseURL: "https://fixture.invalid/anthropic",
    thinking: "disabled",
    reasoningEffort: "off",
    maxTokens: 100,
  });
  const adapter = new DeepSeekAdapter({
    options: () => adapterOptions,
    resolveAuth: async () => ({ headers: {} }),
    resolveUserId: () => "fixture",
    prepareExtensions: async () => ({ fields: {}, accept: async () => {} }),
  });
  const ledger = {
    reserve: vi.fn(async () => {}),
    claimDispatch: vi.fn(async () => true),
    settle: vi.fn(async () => {}),
    markUnknown: vi.fn(async () => {}),
  };
  const meter = new MeteredProvider(
    ledger as unknown as BudgetLedger,
    prices,
    async () => {
      throw Error("unused");
    },
  );
  const stream = meter.streamMetered(request, () =>
    adapter.stream({
      provider: "fixture",
      model: "deepseek-flash",
      maxTokens: 100,
      signal: options.signal,
      messages: [
        {
          id: MessageId("fixture"),
          role: "user",
          content: [{ type: "text", text: "hello" }],
        },
      ],
    }),
  );
  const consume = async () => {
    const chunks = [];
    for await (const chunk of stream) {
      if (chunk.type === "finish") expect(ledger.settle).toHaveBeenCalledOnce();
      chunks.push(chunk);
    }
    return chunks;
  };
  return { ledger, stream, consume, transport };
}
afterEach(() => vi.unstubAllGlobals());

test.each([
  ["absent", undefined],
  ["empty", {}],
  ["missing output", { input_tokens: 10 }],
  ["null output", { output_tokens: null }],
  ["negative output", { output_tokens: -1 }],
  ["fractional output", { output_tokens: 0.5 }],
])("final usage %s never settles start-only usage", async (_, usage) => {
  const { ledger, consume, transport } = setup(events(usage));
  await expect(consume()).rejects.toThrow();
  expect(ledger.settle).not.toHaveBeenCalled();
  expect(ledger.markUnknown).toHaveBeenCalledExactlyOnceWith("fixture");
  expect(transport).toHaveBeenCalledOnce();
});

test.each([
  ["missing", undefined],
  ["empty", {}],
  ["no input", { output_tokens: 0 }],
])("start input usage %s is not defaulted to zero", async (_, usage) => {
  const wire = events({ output_tokens: 3 });
  wire[0] = {
    type: "message_start",
    message: {
      id: "fixture",
      role: "assistant",
      model: "deepseek-flash",
      content: [],
      usage,
    },
  } as any;
  const { ledger, consume } = setup(wire);
  await expect(consume()).rejects.toThrow();
  expect(ledger.settle).not.toHaveBeenCalled();
  expect(ledger.markUnknown).toHaveBeenCalledOnce();
});

test.each([false, true])(
  "complete final usage settles before finish (fragmented=%s)",
  async (fragment) => {
    const { ledger, consume } = setup(events({ output_tokens: 3 }), {
      fragment,
    });
    expect((await consume()).at(-1)?.type).toBe("finish");
    expect(ledger.settle).toHaveBeenCalledWith(
      "fixture",
      { currency: "CNY", units: 16n },
      { inputTokens: 10, outputTokens: 3, totalTokens: 13 },
      expectedFixedPriceReceipt("16"),
    );
    expect(ledger.markUnknown).not.toHaveBeenCalled();
  },
);

test("authoritative zero usage remains a valid zero charge", async () => {
  const { ledger, consume } = setup(
    events({ output_tokens: 0 }, { input_tokens: 0, output_tokens: 0 }),
  );
  await consume();
  expect(ledger.settle).toHaveBeenCalledWith(
    "fixture",
    { currency: "CNY", units: 0n },
    { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    expectedFixedPriceReceipt("0"),
  );
  expect(ledger.markUnknown).not.toHaveBeenCalled();
});

test("partial delta usage cannot substitute for missing terminal usage", async () => {
  const wire = events(undefined);
  wire.splice(4, 0, {
    type: "message_delta",
    delta: {},
    usage: { output_tokens: 1 },
  } as any);
  const { ledger, consume } = setup(wire);
  await expect(consume()).rejects.toThrow();
  expect(ledger.settle).not.toHaveBeenCalled();
  expect(ledger.markUnknown).toHaveBeenCalledOnce();
});

test("truncated stream preserves unknown despite a complete usage delta", async () => {
  const { ledger, consume } = setup(events({ output_tokens: 3 }).slice(0, -1));
  await expect(consume()).rejects.toThrow();
  expect(ledger.settle).not.toHaveBeenCalled();
  expect(ledger.markUnknown).toHaveBeenCalledOnce();
});

test("consumer cancellation before terminal usage preserves unknown", async () => {
  const { ledger, stream } = setup(events({ output_tokens: 3 }), {
    fragment: true,
  });
  expect((await stream.next()).value?.type).toBe("block-start");
  await stream.return();
  expect(ledger.settle).not.toHaveBeenCalled();
  expect(ledger.markUnknown).toHaveBeenCalledOnce();
});

test("aborted request preserves unknown", async () => {
  const { ledger, consume } = setup(events({ output_tokens: 3 }), {
    signal: AbortSignal.abort(),
  });
  await expect(consume()).rejects.toThrow();
  expect(ledger.settle).not.toHaveBeenCalled();
  expect(ledger.markUnknown).toHaveBeenCalledOnce();
});

test("usage after a terminal delta cannot overwrite the authoritative amount", async () => {
  const wire = events({ output_tokens: 3 });
  wire.splice(5, 0, {
    type: "message_delta",
    delta: {},
    usage: { output_tokens: 0 },
  } as any);
  const { ledger, consume } = setup(wire);
  await expect(consume()).rejects.toThrow();
  expect(ledger.settle).not.toHaveBeenCalled();
  expect(ledger.markUnknown).toHaveBeenCalledOnce();
});

test("proxy-rewritten Request objects still require final usage", async () => {
  const body = events(undefined)
    .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
    .join("");
  const guarded = authoritativeMessagesFetch(async () => new Response(body));
  const response = await guarded(
    new Request(
      "http://127.0.0.1:12345/bili/https://api.deepseek.com/anthropic/v1/messages",
      {
        method: "POST",
        headers: { "x-deepseek-harness-user-id": "fixture" },
        body: "{}",
      },
    ),
  );
  await expect(response.text()).rejects.toMatchObject({
    code: "MALFORMED_RESPONSE",
  });
});

test("discovery, unmarked traffic and HTTP errors keep their response intact", async () => {
  for (const [url, method, marked, status] of [
    ["https://fixture.invalid/models", "GET", true, 200],
    ["https://fixture.invalid/messages", "POST", false, 200],
    ["https://fixture.invalid/messages", "POST", true, 401],
  ] as const) {
    const original = new Response("not SSE", { status });
    const guarded = authoritativeMessagesFetch(async () => original);
    const response = await guarded(url, {
      method,
      headers: marked ? { "x-deepseek-harness-user-id": "fixture" } : {},
    });
    expect(response).toBe(original);
    expect(await response.text()).toBe("not SSE");
  }
});
