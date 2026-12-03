import { InvestigationService } from "../../packages/investigation/src/investigation/service";
import { normalizeScope } from "../../packages/investigation/src/investigation/scope";
import { renderTaskBrief } from "../../packages/investigation/src/tasks/brief";
import { protectedContextText } from "../../packages/investigation/src/context/policy";
import { expect, test, vi } from "vitest";
import {
  MaterialStore,
  redact,
} from "../../packages/investigation/src/materials/store";
import { ObservationStore } from "../../packages/investigation/src/memory/observations";
import { scopeReady } from "../../packages/investigation/src/report/validate";
const scope = {
  project: "fixture",
  environment: "test",
  version: "v1",
  timeStart: "2026-11-11",
  timeEnd: "2026-11-12",
  revision: 1,
};
test.each([
  'password="alpha beta gamma"',
  '{"password":"alpha beta gamma"}',
  JSON.stringify({ payload: 'token="alpha beta gamma"' }),
  'password="alpha \\" beta gamma"',
  "secret='alpha beta gamma'",
  'private_key="alpha beta gamma"',
  "access_key: 'alpha beta gamma'",
  "Authorization: Basic alpha",
  '{"accessToken":"alpha beta gamma"}',
  '{"client_secret":"alpha beta gamma"}',
  '{"privateKey":"alpha beta gamma"}',
])("redacts whole quoted values including escaped JSON: %s", (input) => {
  const result = redact(input);
  expect(result).not.toMatch(/alpha|beta|gamma/);
  expect(result).toContain("[REDACTED]");
});
test("token usage counters are not mistaken for secrets", () => {
  const usage = '{"inputTokens":5,"maxTokens":9,"tokens":3}';
  expect(redact(usage)).toBe(usage);
});
test("scope rejects extra keys before they enter model context", () => {
  expect(scopeReady({ ...scope, extraSecret: "synthetic" } as any)).toBe(false);
});
test("material metadata uses the same redaction as content", async () => {
  const writes: any[][] = [];
  const store = new MaterialStore({
    query: async (_: string, args: any[]) => {
      writes.push(args);
      return { rows: [] };
    },
  } as any);
  await store.save("token=synthetic-name.log", "safe", scope);
  expect(JSON.stringify(writes)).not.toContain("synthetic");
});
test("observations redact structured sensitive values before serialization", async () => {
  let captured = "";
  const store = new ObservationStore({
    query: async (sql: string, args: any[]) => {
      if (sql.startsWith("SELECT s."))
        return { rows: [{ investigation_id: "i", scope_revision: 1, scope }] };
      captured = args[7];
      return { rows: [{ id: args[0] }] };
    },
  } as any);
  await store.captureObservation({
    eventId: "e",
    sessionId: "s",
    kind: "assistant/message",
    payload: {
      token: { nested: "synthetic-nested" },
      message: 'password="synthetic quoted value"',
    },
  });
  expect(captured).not.toContain("synthetic");
  expect(JSON.parse(captured).token).toBe("[REDACTED]");
});

test("provider prompt and protected context exclude sanitized content and metadata secrets", async () => {
  let row: any;
  const store = new MaterialStore({
    query: async (_: string, args: any[]) => {
      row = {
        id: args[0],
        name: args[1],
        content: args[2],
        hash: args[3],
        scope: JSON.parse(args[4]),
      };
      return { rows: [] };
    },
  } as any);
  const saved = await store.save(
    "token=synthetic-name.log",
    'password="synthetic content value"',
    scope,
  );
  const input = {
    id: "i",
    scope: row.scope,
    materials: [
      { id: row.id, name: row.name, ref: saved.ref, preview: row.content },
    ],
  };
  const sent = [renderTaskBrief(input), protectedContextText(input, [row.id])];
  expect(sent.join("\n")).not.toContain("synthetic");
  expect(sent.join("\n")).toContain("[REDACTED]");
});

test.each(["project", "environment", "version"] as const)(
  "secret-bearing %s identity is rejected before persistence or provider dispatch",
  async (field) => {
    const unsafe = { ...scope, [field]: 'token="synthetic scope value"' };
    const query = vi.fn();
    const connect = vi.fn();
    const provider = vi.fn();
    const pool = { query, connect } as any;
    const store = new MaterialStore(pool);
    expect(() => normalizeScope(unsafe)).toThrow(
      "Sensitive values are not allowed in scope identity fields",
    );
    await expect(
      store.save("safe.log", "safe content", unsafe),
    ).rejects.toThrow(
      "Sensitive values are not allowed in scope identity fields",
    );
    const service = new InvestigationService(pool, store, provider);
    await expect(
      service
        .createInvestigation(unsafe, [], { currency: "CNY", units: 0n })
        .then((id) => service.run(id)),
    ).rejects.toThrow(
      "Sensitive values are not allowed in scope identity fields",
    );
    expect(query).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
    expect(provider).not.toHaveBeenCalled();
  },
);
test("clean scope identities retain their distinct original values", () => {
  expect(normalizeScope(scope)).toEqual(scope);
  expect(normalizeScope({ ...scope, project: "other-project" }).project).toBe(
    "other-project",
  );
});
