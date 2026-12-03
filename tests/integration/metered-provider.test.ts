import { applyAllMigrations } from "../../scripts/migrations.mjs";
import { beforeAll, beforeEach, afterAll, test, expect } from "vitest";
import { Pool } from "pg";
import { BudgetLedger } from "../../packages/investigation/src/budget/ledger";
import { MeteredProvider } from "../../packages/investigation/src/runtime/metered-provider";
import type {
  BillableRequest,
  CallResult,
} from "../../packages/investigation/src/budget/pricing";
const pool = new Pool({
  connectionString: "postgres://postgres@127.0.0.1:55439/investigation_test",
  max: 8,
});
const ledger = new BudgetLedger(pool);
const scope = { investigationId: "meter" };
const prices = {
  version: "fixture-v1",
  environment: "test" as const,
  currency: "CNY",
  unitScale: 6,
  source: "synthetic fixture",
  capturedAt: "2026-11-11T00:00:00Z",
  models: {
    "fixture:small": {
      maxInputTokens: 1000,
      maxOutputTokens: 100,
      inputRate: "1000000",
      outputRate: "2000000",
      cacheReadRate: "500000",
      cacheWriteRate: "1000000",
      reasoningIncludedInOutput: true,
    },
  },
};
const request = (
  id: string,
  kind: BillableRequest["kind"] = "investigation",
): BillableRequest => ({
  attemptId: id,
  scope,
  kind,
  selection: { provider: "fixture", model: "small" },
  messages: [{ role: "user", content: "fixture" }],
  maxOutputTokens: 100,
});
beforeAll(async () => {
  await applyAllMigrations(pool);
});
beforeEach(async () => {
  await pool.query("TRUNCATE budget_attempts,budget_accounts CASCADE");
  await pool.query(
    "INSERT INTO budget_accounts(id,currency,unit_scale,limit_units,closing_units) VALUES('meter','CNY',6,100000,1000)",
  );
});
afterAll(() => pool.end());
test("timeout after acceptance stays unknown and is not automatically retried", async () => {
  let received = 0;
  const service = new MeteredProvider(ledger, prices, async () => {
    received++;
    throw new Error("socket closed after acceptance");
  });
  await expect(service.executeMetered(request("a"))).rejects.toThrow(
    "socket closed",
  );
  expect(received).toBe(1);
  expect((await ledger.balance(scope)).unknown.units).toBe(1200n);
  await expect(service.executeMetered(request("b"))).rejects.toThrow("unknown");
  expect(received).toBe(1);
});
test("explicit retry after a known outcome uses a new reservation", async () => {
  const received: string[] = [];
  const service = new MeteredProvider(ledger, prices, async (r) => {
    received.push(r.attemptId);
    return {
      response: r.attemptId === "a" ? { error: "fixture rejection" } : "ok",
      usage: { inputTokens: 10, outputTokens: 3 },
    };
  });
  await service.executeMetered(request("a"));
  await service.executeMetered(request("b"));
  expect(received).toEqual(["a", "b"]);
  expect((await ledger.balance(scope)).settled.units).toBe(32n);
  await expect(service.executeMetered(request("b"))).rejects.toThrow("already");
  expect(received).toHaveLength(2);
});
test("reasoning included in output is not charged twice", async () => {
  const service = new MeteredProvider(ledger, prices, async () => ({
    response: "ok",
    usage: { inputTokens: 10, outputTokens: 20, reasoningTokens: 15 },
  }));
  await service.executeMetered(request("a"));
  expect((await ledger.balance(scope)).settled.units).toBe(50n);
});
test("reservation is committed before every fee kind reaches the transport", async () => {
  const service = new MeteredProvider(ledger, prices, async (r) => {
    const rows = await pool.query(
      "SELECT status,dispatched_at FROM budget_attempts WHERE id=$1",
      [r.attemptId],
    );
    expect(rows.rows[0].status).toBe("reserved");
    expect(rows.rows[0].dispatched_at).not.toBeNull();
    return { response: "ok", usage: { inputTokens: 1, outputTokens: 1 } };
  });
  for (const kind of [
    "investigation",
    "judge",
    "memory",
    "compression",
  ] as const)
    await service.executeMetered(request(kind, kind));
  expect((await ledger.balance(scope)).settled.units).toBe(12n);
});
test("missing usage is unknown rather than free", async () => {
  const service = new MeteredProvider(
    ledger,
    prices,
    async () => ({ response: "ok" }) as CallResult,
  );
  await expect(service.executeMetered(request("a"))).rejects.toThrow("usage");
  expect((await ledger.balance(scope)).unknown.units).toBe(1200n);
});
test("unknown price and insufficient budget prevent any transport call", async () => {
  let calls = 0;
  const service = new MeteredProvider(ledger, prices, async () => {
    calls++;
    return { response: "ok", usage: { inputTokens: 1, outputTokens: 1 } };
  });
  await expect(
    service.executeMetered({
      ...request("a"),
      selection: { provider: "fixture", model: "unknown" },
    }),
  ).rejects.toThrow("price");
  await pool.query(
    "UPDATE budget_accounts SET limit_units=1000 WHERE id='meter'",
  );
  await expect(service.executeMetered(request("b"))).rejects.toThrow(
    "Insufficient",
  );
  expect(calls).toBe(0);
});
test("only twelve actual attempts can be claimed even under concurrency", async () => {
  let calls = 0;
  const service = new MeteredProvider(ledger, prices, async () => {
    calls++;
    return { response: "ok", usage: { inputTokens: 1, outputTokens: 1 } };
  });
  const results = await Promise.allSettled(
    Array.from({ length: 14 }, (_, i) =>
      service.executeMetered(request(String(i))),
    ),
  );
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(12);
  expect(calls).toBe(12);
});
test("closed investigation cannot start a background memory call", async () => {
  await ledger.closeAccount("meter");
  let calls = 0;
  const service = new MeteredProvider(ledger, prices, async () => {
    calls++;
    return { response: "ok", usage: { inputTokens: 1, outputTokens: 1 } };
  });
  await expect(service.executeMetered(request("a", "memory"))).rejects.toThrow(
    "closed",
  );
  expect(calls).toBe(0);
});
test("fake prices cannot authorize real-mode requests", () => {
  expect(
    () =>
      new MeteredProvider(
        ledger,
        prices,
        async () => {
          throw new Error("unreachable");
        },
        "real",
      ),
  ).toThrow("price environment");
});
test("stream consumer cancellation retains uncertain charges", async () => {
  const service = new MeteredProvider(ledger, prices, async () => {
    throw new Error("unused");
  });
  async function* source() {
    yield { type: "text-delta" as const, index: 0, text: "partial" };
    yield {
      type: "usage" as const,
      usage: { inputTokens: 10, outputTokens: 3 },
    };
    yield { type: "finish" as const, reason: { kind: "stop" as const } };
  }
  const stream = service.streamMetered(request("a"), source);
  const first = await stream.next();
  expect(first.value?.type).toBe("text-delta");
  await stream.return();
  expect((await ledger.balance(scope)).unknown.units).toBe(1200n);
});
test("stream completes only after authoritative usage is settled", async () => {
  const service = new MeteredProvider(ledger, prices, async () => {
    throw new Error("unused");
  });
  async function* source() {
    yield {
      type: "usage" as const,
      usage: { inputTokens: 10, outputTokens: 3 },
    };
    yield { type: "finish" as const, reason: { kind: "stop" as const } };
  }
  const chunks = [];
  for await (const chunk of service.streamMetered(request("a"), source)) {
    chunks.push(chunk);
    if (chunk.type === "finish")
      expect((await ledger.balance(scope)).settled.units).toBe(16n);
  }
  expect(chunks.at(-1)?.type).toBe("finish");
});
test("real dsh model request passes through the persistent meter", async () => {
  const { DeepSeekHarness } = await import("@deepseek-ai/dsh-sdk-client");
  const { mkdtemp, writeFile, rm } = await import("node:fs/promises");
  const { join, resolve } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(join(tmpdir(), "investigation-meter-native-"));
  const patch = join(dir, "meter.patch.yml");
  await writeFile(
    patch,
    "- insert:\n    - id: fake\n      name: " +
      JSON.stringify(resolve("tests/support/fake-provider.mjs")) +
      "\n    - id: meter\n      name: " +
      JSON.stringify(resolve("tests/support/metering-plugin.ts")) +
      "\n",
  );
  const harness = new DeepSeekHarness({
    profile: "sdk-minimal",
    dshHome: join(dir, "home"),
    processCwd: dir,
    patches: [resolve("profiles/investigation.patch.yml"), patch],
    provider: "investigation-fake",
    model: "fixture",
    maxTokens: 100,
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      INVESTIGATION_TEST_TRACE: join(dir, "trace"),
      ...(process.env.PGOPTIONS ? { PGOPTIONS: process.env.PGOPTIONS } : {}),
    },
    initializeTimeoutMs: 10000,
    requestTimeoutMs: 10000,
  });
  try {
    expect((await harness.run("fixture")).finalResponse).toBe(
      "fixture-complete",
    );
    expect((await ledger.balance(scope)).settled.units).toBe(16n);
  } catch (error) {
    console.error("isolated meter startup", (harness.client as any).stderrTail);
    throw error;
  } finally {
    await harness.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("each charge retains its price version and authoritative usage", async () => {
  const service = new MeteredProvider(ledger, prices, async () => ({
    response: "ok",
    usage: { inputTokens: 10, outputTokens: 3 },
  }));
  await service.executeMetered(request("audit"));
  const row = (
    await pool.query("SELECT quote,usage FROM budget_attempts WHERE id=$1", [
      "audit",
    ])
  ).rows[0];
  expect(row.quote?.version).toBe("fixture-v1");
  expect(row.usage?.inputTokens).toBe(10);
  expect(JSON.stringify(row.quote)).not.toContain("messages");
});
test("unqualified output bounds and separate reasoning billing are blocked", async () => {
  let calls = 0;
  const transport = async () => {
    calls++;
    return { response: "ok", usage: { inputTokens: 1, outputTokens: 1 } };
  };
  const service = new MeteredProvider(ledger, prices, transport);
  await expect(
    service.executeMetered({ ...request("a"), maxOutputTokens: 0 }),
  ).rejects.toThrow("output upper bound");
  const separate = {
    ...prices,
    models: {
      "fixture:small": {
        ...prices.models["fixture:small"],
        reasoningIncludedInOutput: false,
      },
    },
  };
  await expect(
    new MeteredProvider(ledger, separate, transport).executeMetered(
      request("b"),
    ),
  ).rejects.toThrow("Separate reasoning");
  expect(calls).toBe(0);
});
test("price unit scale cannot be silently applied to a different account scale", async () => {
  await pool.query("UPDATE budget_accounts SET unit_scale=2 WHERE id='meter'");
  let calls = 0;
  const service = new MeteredProvider(ledger, prices, async () => {
    calls++;
    return { response: "ok", usage: { inputTokens: 1, outputTokens: 1 } };
  });
  await expect(service.executeMetered(request("a"))).rejects.toThrow("scale");
  expect(calls).toBe(0);
});
test("stream failure preserves a safe provider code without exposing error text", async () => {
  const service = new MeteredProvider(ledger, prices, async () => {
    throw new Error("unused");
  });
  async function* source() {
    yield {
      type: "finish" as const,
      reason: {
        kind: "error" as const,
        failure: { code: "FIXTURE_FAILURE", message: "password=must-not-leak" },
      },
    };
  }
  await expect(
    (async () => {
      for await (const _ of service.streamMetered(request("a"), source)) {
        // Drain the stream; only completion and metering matter.
      }
    })(),
  ).rejects.toThrow("FIXTURE_FAILURE");
  expect((await ledger.balance(scope)).unknown.units).toBe(1200n);
});
test.each(["error", "aborted", "truncated"] as const)(
  "partial usage followed by %s preserves the full unknown reservation",
  async (kind) => {
    const service = new MeteredProvider(ledger, prices, async () => {
      throw Error("unused");
    });
    async function* source() {
      yield {
        type: "usage" as const,
        usage: { inputTokens: 10, outputTokens: 0 },
      };
      yield { type: "text-delta" as const, index: 0, text: "partial output" };
      if (kind !== "truncated")
        yield {
          type: "finish" as const,
          reason: {
            kind,
            failure: {
              code: "CONNECTION_RESET",
              message: "fixture-private-message",
            },
          },
        };
    }
    await expect(
      (async () => {
        for await (const _ of service.streamMetered(
          request("partial"),
          source,
        )) {
          // Drain the stream; only completion and metering matter.
        }
      })(),
    ).rejects.toThrow();
    const balance = await ledger.balance(scope);
    expect(balance.unknown.units).toBe(1200n);
    expect(balance.settled.units).toBe(0n);
    await expect(service.executeMetered(request("retry"))).rejects.toThrow(
      "unknown",
    );
  },
);
