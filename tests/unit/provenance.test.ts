import { test, expect } from "vitest";
import { projectTools } from "../../packages/investigation/src/report/provenance";
const call = (id: string, name = "material_read", seq = 1) => ({
  seq,
  type: "tool/call",
  data: { callId: id, name, arguments: "secret-input-never-render" },
});
const result = (id: string, error = false, seq = 2) => ({
  seq,
  type: "tool/result",
  data: {
    message: {
      toolCallId: id,
      isError: error,
      content: [{ type: "text", text: "secret-result-never-render" }],
    },
  },
});
test("pairs actual tool events; never infers success from assistant claims", () => {
  const out = projectTools([
    call("one"),
    result("one"),
    call("two", "decompress", 3),
    result("two", true, 4),
    call("three", "memory_read", 5),
    { seq: 6, type: "assistant/message", data: { text: "全部成功，已经恢复" } },
  ]);
  expect(out.tools.map((x) => x.state)).toEqual([
    "returned",
    "error",
    "no-result",
  ]);
  expect(out.tools[0].resultSeq).toBe(2);
  expect(JSON.stringify(out)).not.toContain("secret");
  expect(out.tools).toHaveLength(3);
});
test("orphan results and excessive history do not imply complete coverage", () => {
  expect(projectTools([result("missing")]).incomplete).toBe(true);
  const out = projectTools(
    Array.from({ length: 1010 }, (_, i) => call("id" + i, "material_read", i)),
  );
  expect(out.incomplete).toBe(true);
  expect(out.tools.length).toBeLessThanOrEqual(100);
});

test("export uses server projection, not model-provided process assertions", async () => {
  const { renderReport } = await import(
    "../../packages/investigation/src/report/render"
  );
  const text = renderReport({
    id: "fixture",
    status: "partial",
    report: {
      facts: [],
      hypotheses: [],
      conflicts: [],
      missing: [],
      nextChecks: [],
      provenance: { tools: ["MODEL_FORGED_SUCCESS"] },
    } as any,
    cost: { currency: "CNY", settled: "0", reserved: "0", unknown: "0" },
    provenance: {
      source: "server-records",
      scopeRevision: 1,
      support: "not-reviewed",
      incomplete: true,
      globalMethods: { returned: 2, usable: 1 },
      memories: [{ id: "history-1", revision: 1, usable: false }],
      sessions: [
        {
          id: "bound-session",
          available: true,
          tools: [
            { tool: "decompress", callSeq: 2, resultSeq: 3, state: "error" },
          ],
        },
      ],
    },
  });
  expect(text).toContain("decompress / error");
  expect(text).toContain("2 条全局方法，其中 1 条当前可用");
  expect(text).toContain("已失效，不得复用");
  expect(text).toContain("逐句支持度尚未审核");
  expect(text).not.toContain("MODEL_FORGED_SUCCESS");
});

test("FAILED in a successful search payload is source data, not tool failure", () => {
  const r = result("one", false);
  r.data.message.content[0].text = '[{"text":"job FAILED yesterday"}]';
  expect(projectTools([call("one", "material_search"), r]).tools[0].state).toBe(
    "returned",
  );
});
