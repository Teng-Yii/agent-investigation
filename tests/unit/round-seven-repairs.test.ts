import { test, expect } from "vitest";
import { readFile } from "node:fs/promises";
import {
  presentationIssues,
  validateGeneratedReport,
} from "../../packages/investigation/src/report/presentation";
const empty = {
  facts: [],
  hypotheses: [],
  conflicts: [],
  missing: [],
  nextChecks: [],
};
const load = async () =>
  JSON.parse(
    await readFile(
      "tests/fixtures/report-replay/team-real-pilot-r7-20261116-results.json",
      "utf8",
    ),
  );
test("original real timing negation is accepted unchanged through source and presentation validation", async () => {
  const c = (await load()).cases[1],
    o = c.outputs.find((x: any) => x.input.role === "log"),
    raw = o.replies.find((r: any) => r.finish.includes("stop")).text,
    report = JSON.parse(raw);
  const fixture = JSON.parse(
    await readFile("tests/fixtures/report-replay/team-real-pilot-20261113-cases.json", "utf8"),
  ).cases.find((x: any) => x.version === c.caseVersion);
  const catalog = new Map(
    o.input.materials.map((m: any) => [
      m.id,
      {
        ...m,
        content: fixture.materials.find((f: any) => f.name === m.name).content,
        scope: c.scope,
        hash: m.ref.hash,
        revision: m.ref.revision,
      },
    ]),
  );
  const store = {
    get: async (id: string) => catalog.get(id),
    readEvidence: async (ref: any) =>
      (catalog.get(ref.materialId) as any).content
        .split("\n")
        .slice(ref.startLine - 1, ref.endLine)
        .join("\n"),
  } as any;
  expect(
    (
      await validateGeneratedReport(
        report,
        c.scope,
        store,
        o.input.materials.map((m: any) => m.id),
      )
    ).issues,
  ).toEqual([]);
  expect(JSON.stringify(report)).toBe(JSON.stringify(JSON.parse(raw)));
});
test.each([
  "因此不能仅凭此差值认定还有100ms的其他耗时或未归因耗时。",
  "所以不能根据差额推断剩余耗时为96ms。",
])("bounded negative assertion stays negative: %s", async (text) => {
  const scope = (await load()).cases[1].scope;
  expect(
    presentationIssues(
      { ...empty, hypotheses: [{ text, evidence: [] }] },
      scope,
    ),
  ).toEqual([]);
});
test.each([
  "这部分耗时未被归因，因此不能仅凭差值认定剩余耗时。",
  "因此不能仅凭此差值认定未归因耗时，但剩余耗时为100ms。",
  "不能否认剩余耗时为100ms。",
  "剩余耗时为100ms，因此不能将差额作为剩余耗时。",
])("negative wording cannot excuse a positive assertion: %s", async (text) => {
  const scope = (await load()).cases[1].scope;
  expect(
    presentationIssues(
      { ...empty, hypotheses: [{ text, evidence: [] }] },
      scope,
    ),
  ).toContainEqual(
    expect.objectContaining({
      code: "TIMING_RESIDUAL_WITHOUT_EVIDENCE",
      path: "/hypotheses/0/text",
    }),
  );
});
test("real configuration premise overreach is rejected with its field; narrow conclusion remains usable", async () => {
  const c = (await load()).cases[0],
    o = c.outputs.find((x: any) => x.input.role === "code"),
    r = JSON.parse(o.replies.find((x: any) => x.finish.includes("stop")).text);
  expect(presentationIssues(r, c.scope)).toContainEqual(
    expect.objectContaining({
      code: "CONFIG_PREMISE_OVERGENERALIZATION",
      path: "/hypotheses/1/text",
    }),
  );
  for (const text of [
    "若实际生效值仍为60，则连接池等待假设的前提不成立。",
    "若池容量没有下调，则可以排除连接池等待。",
  ])
    expect(
      presentationIssues(
        { ...empty, hypotheses: [{ text, evidence: [] }] },
        c.scope,
      ),
    ).toContainEqual(
      expect.objectContaining({ code: "CONFIG_PREMISE_OVERGENERALIZATION" }),
    );
  for (const text of [
    "若实际生效值仍为20，则只能否定“下调到2已生效”的解释，不能据此排除连接池等待。",
    "若实际配置未变化，也不能否定排队等待；应核对独立运行证据。",
    "该请求记录连接等待为0ms，不支持它由连接等待导致超时。",
  ])
    expect(
      presentationIssues(
        { ...empty, hypotheses: [{ text, evidence: [] }] },
        c.scope,
      ),
    ).toEqual([]);
});
test("timing diagnostics locate unreferenced fields and review reasons without echoing text", async () => {
  const scope = (await load()).cases[1].scope,
    text = "剩余耗时为96ms。";
  expect(
    presentationIssues({ ...empty, conflicts: [text] }, scope),
  ).toContainEqual(
    expect.objectContaining({
      code: "TIMING_RESIDUAL_WITHOUT_EVIDENCE",
      path: "/conflicts/0",
    }),
  );
  const r = {
    ...empty,
    hypothesisReviews: [
      {
        targetId: "untrusted-target",
        verdict: "unresolved",
        support: [],
        against: [],
        context: [{ reason: text, ref: {}, quote: "x" }],
        nextCheck: "核对实际口径",
      },
    ],
  } as any;
  const issues = presentationIssues(r, scope);
  expect(issues).toContainEqual(
    expect.objectContaining({
      code: "TIMING_RESIDUAL_WITHOUT_EVIDENCE",
      path: "/hypothesisReviews/0/context/0/reason",
    }),
  );
  expect(JSON.stringify(issues)).not.toContain("untrusted-target");
  expect(JSON.stringify(issues)).not.toContain("96");
});
test.each([
  "若配置仍为20，应继续核对。若逐请求运行记录证明连接获取耗时均为0，则可以排除连接池等待。",
  "若配置未生效，则可以排除连接池等待由此次配置变更引起的解释。",
  "若配置仍为20且该请求追踪证实连接获取等待为0，则可以排除该请求的连接池等待。",
])(
  "configuration check does not conflate independent or narrowed reasoning: %s",
  async (text) => {
    const scope = (await load()).cases[0].scope;
    expect(
      presentationIssues(
        { ...empty, hypotheses: [{ text, evidence: [] }] },
        scope,
      ),
    ).toEqual([]);
  },
);
test.each([
  "因此不能根据差额推断网络耗时却可以确定剩余耗时为96ms。",
  "因此不能仅凭差值认定网络耗时而剩余耗时为96ms。",
])("adversative starts a separate affirmative assertion: %s", async (text) => {
  const scope = (await load()).cases[1].scope;
  expect(
    presentationIssues(
      { ...empty, hypotheses: [{ text, evidence: [] }] },
      scope,
    ),
  ).toContainEqual(
    expect.objectContaining({
      code: "TIMING_RESIDUAL_WITHOUT_EVIDENCE",
      path: "/hypotheses/0/text",
    }),
  );
});
test("rather-than phrase does not turn a negated assertion into an affirmative one", async () => {
  const scope = (await load()).cases[1].scope;
  expect(
    presentationIssues(
      {
        ...empty,
        hypotheses: [
          { text: "不能确认剩余耗时为96ms而非网络耗时。", evidence: [] },
        ],
      },
      scope,
    ),
  ).toEqual([]);
});
test.each([
  "同时也不能仅凭这些数字断言剩余耗时为100ms。",
  "并且不能把差值认定为未归因耗时。",
  // Real r8 log-worker texts (2026-11-16) that were wrongly rejected.
  "两条记录中，连接池等待耗时与总耗时分别相差 50 毫秒和 50 毫秒，SQL 耗时与上游耗时之和分别为 25 毫秒和 22 毫秒。材料既未说明各计时段是否互不重叠，也未定义总耗时的计量口径，因此不能据此拆分已覆盖或未覆盖的耗时，也不能把差值称为未归因耗时。",
  "由于该请求的 db_ms（4 毫秒）远小于 total_ms（3700 毫秒），把这条请求的主要耗时归因于数据库的解释被削弱；但材料未定义各计时字段的口径与包含关系，不能把字段相加，也不能仅凭数值差值断言存在未归因或剩余耗时。",
])(
  "a negated residual clause led by 也 is not an assertion: %s",
  async (text) => {
    const scope = (await load()).cases[1].scope;
    expect(
      presentationIssues(
        { ...empty, hypotheses: [{ text, evidence: [] }] },
        scope,
      ).filter((i) => i.code === "TIMING_RESIDUAL_WITHOUT_EVIDENCE"),
    ).toEqual([]);
  },
);
test.each([
  "同时也不能仅凭这些数字断言根因，但剩余耗时为100ms。",
  "更不能忽略剩余耗时为100ms。",
  "也不能把差值称为未归因耗时，但剩余耗时为100ms。",
  "差值说明这部分耗时未归因，也不能忽略。",
])(
  "an affirmative residual still fails next to a 也-negation: %s",
  async (text) => {
    const scope = (await load()).cases[1].scope;
    expect(
      presentationIssues(
        { ...empty, hypotheses: [{ text, evidence: [] }] },
        scope,
      ),
    ).toContainEqual(
      expect.objectContaining({ code: "TIMING_RESIDUAL_WITHOUT_EVIDENCE" }),
    );
  },
);
