import { expect, test } from "vitest";
import {
  buildReviewSources,
  decodeCompactReview,
  COMPACT_REVIEW_CONTRACT,
} from "../../packages/investigation/src/report/compact-review";
const ref = {
  materialId: "m",
  revision: 1,
  hash: "h",
  startLine: 1,
  endLine: 2,
};
const targets = [
  {
    id: "h_code_1",
    role: "code" as const,
    text: "配置过小导致超时",
    evidence: [ref],
  },
];
const sources = [
  {
    id: "s1",
    ref: { ...ref, endLine: 1 },
    quote: "const timeoutMs = 4000;",
    materialName: "config.ts",
  },
];
const value = (relation = "premise", verdict = "unresolved") => ({
  reviews: [
    {
      targetId: "h_code_1",
      verdict,
      evidence: [
        {
          sourceId: "s1",
          relation,
          reason: "只是配置前提，不能证明实际超时。",
        },
      ],
      nextCheck: "核对实际耗时与生效配置",
    },
  ],
});
test("compact reply expands immutable citations without echoing source text or hashes", () => {
  const report = decodeCompactReview(value(), targets, sources);
  expect(report.facts).toEqual([]);
  expect(report.conflicts).toEqual([]);
  expect(report.hypothesisReviews![0].context![0]).toMatchObject({
    ref: sources[0].ref,
    quote: sources[0].quote,
    sourceKind: "premise",
  });
  expect(report.hypothesisReviews![0].support).toEqual([]);
  expect(() =>
    decodeCompactReview(value("premise", "supported"), targets, sources),
  ).toThrow();
});
test("unknown IDs, omitted targets, duplicated citations and overlong text fail closed", () => {
  const wrong = value();
  wrong.reviews[0].evidence[0].sourceId = "unknown";
  expect(() => decodeCompactReview(wrong, targets, sources)).toThrow();
  expect(() =>
    decodeCompactReview({ reviews: [] }, targets, sources),
  ).toThrow();
  expect(() =>
    decodeCompactReview(
      { ...value(), conflicts: ["全局没有代码"] },
      targets,
      sources,
    ),
  ).toThrow();
  const long = value();
  long.reviews[0].nextCheck = "核".repeat(121);
  expect(() => decodeCompactReview(long, targets, sources)).toThrow();
  const repeat = value();
  repeat.reviews[0].evidence.push({ ...repeat.reviews[0].evidence[0] });
  expect(() => decodeCompactReview(repeat, targets, sources)).toThrow();
});
test("catalog is bounded, exact, source-authorized and reports omitted long lines", async () => {
  const input = {
    id: "i",
    scope: {} as any,
    materials: [{ id: "m", name: "config.ts", ref, preview: "" }],
    reviewTargets: targets,
  };
  const store = {
    get: async () => ({
      id: "m",
      hash: "h",
      revision: 1,
      content: "const timeoutMs = 4000;\n" + "a".repeat(241),
    }),
  } as any;
  const catalog = await buildReviewSources(input, store);
  expect(catalog.sources).toHaveLength(1);
  expect(catalog.omitted).toBe(1);
  expect(catalog.sources[0].quote).toBe(sources[0].quote);
  await expect(
    buildReviewSources(
      {
        ...input,
        reviewTargets: [
          { ...targets[0], evidence: [{ ...ref, materialId: "foreign" }] },
        ],
      },
      store,
    ),
  ).rejects.toThrow();
  expect(COMPACT_REVIEW_CONTRACT).toBe("compact-v2");
});

test("omitted catalog excerpts are visible without increasing calls or output budget", () => {
  expect(
    decodeCompactReview(value(), targets, sources, 2).missing.join(),
  ).toContain("2 条候选摘录未收录");
  const all = Array.from({ length: 6 }, (_, i) => ({
    ...targets[0],
    id: "h_code_" + i,
  }));
  const maximum = {
    reviews: all.map((t) => ({
      targetId: t.id,
      verdict: "unresolved",
      evidence: [
        { sourceId: "s1", relation: "premise", reason: "前".repeat(80) },
        { sourceId: "s2", relation: "gap", reason: "缺".repeat(80) },
      ],
      nextCheck: "核".repeat(120),
    })),
  };
  expect(
    decodeCompactReview(maximum, all, [
      ...sources,
      { ...sources[0], id: "s2", quote: "尚无观测" },
    ]).hypothesisReviews,
  ).toHaveLength(6);
  expect(JSON.stringify(maximum).length).toBeLessThan(3500);
});

test("a legal 25KB source line does not abort review of adjacent short evidence", async () => {
  const { MaterialStore } = await import(
    "../../packages/investigation/src/materials/store"
  );
  const id = "00000000-0000-0000-0000-000000000001";
  const material = {
    id,
    revision: 1,
    hash: "h",
    content: "x".repeat(25000) + "\nshort evidence",
    kind: "log",
  };
  const store = new MaterialStore({
    query: async () => ({ rows: [material] }),
  } as any);
  const broad = { ...ref, materialId: id };
  const input = {
    id: "i",
    scope: {} as any,
    materials: [{ id, name: "large.log", ref: broad, preview: "" }],
    reviewTargets: [
      { ...targets[0], evidence: [{ ...broad, startLine: 2, endLine: 2 }] },
    ],
  };
  const result = await buildReviewSources(input, store);
  expect(result.sources.map((s) => s.quote)).toEqual(["short evidence"]);
  expect(result.omitted).toBe(1);
});

test("compact responses cannot replace missing target bindings with an empty report", () => {
  expect(() => decodeCompactReview({ reviews: [] }, [], sources)).toThrow();
  expect(() =>
    decodeCompactReview(
      { reviews: [{ ...value().reviews[0], verdict: ["unresolved"] }] },
      targets,
      sources,
    ),
  ).toThrow();
});

test("existing non-target observations can contribute their original source to the catalog", async () => {
  const content = Array.from({ length: 220 }, (_, i) =>
    i === 209 ? "existing_evidence=present" : `line ${i + 1}`,
  ).join("\n");
  const broad = { ...ref, endLine: 200 };
  const narrow = { ...ref, startLine: 210, endLine: 210 };
  const store = {
    get: async () => ({ id: "m", hash: "h", revision: 1, content }),
  } as any;
  const result = await buildReviewSources(
    {
      id: "i",
      scope: {} as any,
      materials: [{ id: "m", name: "source.log", ref: broad, preview: "" }],
      reviewTargets: targets,
      priorReports: [
        {
          facts: [{ text: "已有观测", evidence: [narrow] }],
          hypotheses: [],
          conflicts: [],
          missing: [],
          nextChecks: [],
        },
      ],
    },
    store,
  );
  expect(
    result.sources.some(
      (s) => s.ref.startLine === 210 && s.quote === "existing_evidence=present",
    ),
  ).toBe(true);
});
