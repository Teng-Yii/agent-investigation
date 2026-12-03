import { test, expect } from "vitest";
import { readFile } from "node:fs/promises";
import { parseReportJson } from "../../packages/investigation/src/report/json";
import {
  decodeCompactReview,
  readReviewSources,
  compactReviewSchema,
  COMPACT_REVIEW_CONTRACT,
} from "../../packages/investigation/src/report/compact-review";
const load = async () =>
  JSON.parse(
    await readFile(
      "tests/fixtures/real-output-replay/round-four-review-replies.json",
      "utf8",
    ),
  );
const ref = {
  materialId: "m",
  hash: "h",
  revision: 1,
  startLine: 1,
  endLine: 1,
};
const targets = [
  {
    id: "h_code_1",
    role: "code" as const,
    kind: "hypothesis" as const,
    text: "配置意味着实际等待不会超过四秒",
    evidence: [ref],
  },
];
const sources = [
  {
    id: "s1",
    materialName: "config.ts",
    materialKind: "code" as const,
    ref,
    quote: "timeoutMs:4000",
  },
];
const entry = (relation = "premise", verdict = "unresolved") => ({
  verdict,
  evidence: [
    { sourceId: "s1", relation, reason: "只证明代码参数，未证明运行时上限" },
  ],
  nextCheck: "核对实现与运行时生效值",
});
test("keyed protocol requires each original target once without targetId echo", () => {
  const schema = compactReviewSchema(targets);
  expect(schema.properties.reviews.required).toEqual(["h_code_1"]);
  expect(schema.properties.reviews.additionalProperties).toBe(false);
  const report = decodeCompactReview(
    { reviews: { h_code_1: entry() } },
    targets,
    sources,
    0,
    COMPACT_REVIEW_CONTRACT,
  );
  expect(report.hypothesisReviews![0].targetId).toBe("h_code_1");
  expect(report.hypothesisReviews![0].context![0].sourceKind).toBe("premise");
  expect(() =>
    decodeCompactReview(
      { reviews: { h_code_1: { ...entry(), targetId: "h_code_1" } } },
      targets,
      sources,
      0,
      COMPACT_REVIEW_CONTRACT,
    ),
  ).toThrow();
});
test.each([
  '{"a":1,"a":2}',
  '{"reviews":{"h_log_3":{},"h_log_3":{}}}',
  '{"reviews":{"h_log_3":{},"h_log_\\u0033":{}}}',
])(
  "JSON duplicate keys are rejected before values can overwrite: %s",
  (raw) => {
    expect(() => parseReportJson(raw)).toThrow(/duplicate/i);
  },
);
test("actual repeated target reply is rejected with precise duplicate coverage feedback", async () => {
  const c = (await load())[0];
  expect(
    c.replies[0].reviews.filter((r: any) => r.targetId === "h_log_3"),
  ).toHaveLength(2);
  expect(() =>
    decodeCompactReview(c.replies[0], c.targets, c.sources, 0, "compact-v1"),
  ).toThrow(/duplicate.*h_log_3/i);
});
test("configuration-only support cannot validate a hypothesis; static observations and runtime evidence remain usable", () => {
  expect(() =>
    decodeCompactReview(
      { reviews: { h_code_1: entry("supports", "supported") } },
      targets,
      sources,
      0,
      COMPACT_REVIEW_CONTRACT,
    ),
  ).toThrow(/static/i);
  expect(() =>
    decodeCompactReview(
      { reviews: { h_code_1: entry("supports", "supported") } },
      [{ ...targets[0], kind: "observation" }],
      sources,
      0,
      COMPACT_REVIEW_CONTRACT,
    ),
  ).not.toThrow();
  expect(() =>
    decodeCompactReview(
      { reviews: { h_code_1: entry("supports", "supported") } },
      targets,
      [{ ...sources[0], materialKind: "log" }],
      0,
      COMPACT_REVIEW_CONTRACT,
    ),
  ).not.toThrow();
});
test("actual fourth-round timeout verdict is rejected by new static-evidence guard without rewriting the old reply", async () => {
  const c = (await load())[1],
    target = c.targets.find((t: any) => t.id === "h_code_2"),
    r = c.replies.at(-1).reviews.find((r: any) => r.targetId === target.id);
  expect(target.kind).toBe("hypothesis");
  expect(r.verdict).toBe("supported");
  const { targetId, ...body } = r;
  expect(() =>
    decodeCompactReview(
      { reviews: { [target.id]: body } },
      [target],
      c.sources,
      0,
      COMPACT_REVIEW_CONTRACT,
    ),
  ).toThrow(/static/i);
  expect(r.verdict).toBe("supported");
});

test("escaped strings and independent object keys stay valid while nested duplicate keys fail", () => {
  const value = {
    text: 'literal "key": { braces } and backslash \\ remain data',
    rows: [{ id: 1 }, { id: 2 }],
    nested: { a: { id: 3 } },
  };
  expect(parseReportJson(JSON.stringify(value))).toEqual(value);
  expect(() => parseReportJson('{"outer":[{"id":1,"id":2}]}')).toThrow(
    /duplicate/i,
  );
});
test("source kind is checked against stored material rather than trusting an archived label", async () => {
  const { validateReport } = await import(
    "../../packages/investigation/src/report/validate"
  );
  const scope = {
    project: "p",
    environment: "test",
    version: "v1",
    revision: 1,
    timeStart: "2026-11-14T00:00:00Z",
    timeEnd: "2026-11-14T01:00:00Z",
  };
  const report = decodeCompactReview(
    { reviews: { h_code_1: entry("supports", "supported") } },
    targets,
    [{ ...sources[0], materialKind: "log" }],
    0,
    COMPACT_REVIEW_CONTRACT,
  );
  const store = {
    get: async () => ({ kind: "code", scope }),
    readEvidence: async () => sources[0].quote,
  } as any;
  expect((await validateReport(report, scope, store, ["m"])).errors).toContain(
    "Review material kind mismatch",
  );
});

test("source kind must be a string, not a coercible metadata value", () => {
  expect(() =>
    readReviewSources([{ ...sources[0], materialKind: ["log"] }]),
  ).toThrow(/source kind/i);
});
