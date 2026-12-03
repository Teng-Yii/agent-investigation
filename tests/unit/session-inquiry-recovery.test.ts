import { expect, test, vi } from "vitest";
import { inspectSession } from "../../packages/investigation/src/runtime/session-recovery";
const target = {
  id: "h_code_1",
  role: "code",
  text: "代码观察",
  evidence: [
    { materialId: "m", revision: 1, hash: "h", startLine: 1, endLine: 1 },
  ],
};
const report = {
  facts: [],
  hypotheses: [],
  missing: [],
  conflicts: [],
  nextChecks: [],
};
const user = (input: unknown, source = "user") => ({
  type: "user/message",
  data: {
    source: { kind: source },
    content: [
      {
        type: "text",
        text: "约束\nINVESTIGATION_INPUT=" + JSON.stringify(input),
      },
    ],
  },
});
async function inspect(events: unknown[]) {
  const close = vi.fn();
  const result = await inspectSession(
    {
      sessionPersistence: {
        open: async () => ({ read: async () => ({ events }), close }),
      },
    } as any,
    "saved",
  );
  expect(close).toHaveBeenCalledOnce();
  return result;
}
const complete = [
  {
    type: "assistant/message",
    data: {
      message: { content: [{ type: "text", text: JSON.stringify(report) }] },
    },
  },
  { type: "turn/end", data: { reason: { kind: "completed" } } },
];
test("original request preserves review targets across a repair turn", async () => {
  const result = await inspect([
    user({ role: "coordinator", reviewTargets: [target] }),
    user({ role: "log" }),
    ...complete,
  ]);
  expect(result).toEqual({
    state: "completed",
    report,
    metadata: {
      role: "coordinator",
      requiresReview: true,
      reviewTargets: [target],
    },
  });
});
test("incomplete sessions still retain their required inquiry contract", async () => {
  expect(
    await inspect([user({ role: "coordinator", reviewTargets: [target] })]),
  ).toEqual({
    state: "incomplete",
    metadata: {
      role: "coordinator",
      requiresReview: true,
      reviewTargets: [target],
    },
  });
});
test("malformed targets cannot downgrade a review request to legacy", async () => {
  expect(
    (
      await inspect([
        user({ role: "coordinator", reviewTargets: "bad" }),
        ...complete,
      ])
    ).metadata,
  ).toEqual({ role: "coordinator", requiresReview: true });
});
test("injected context and subsequent requests cannot fabricate initial review requirements", async () => {
  const result = await inspect([
    user({ reviewTargets: [target] }, "hook"),
    user({ role: "log" }),
    user({ role: "coordinator", reviewTargets: [target] }),
    ...complete,
  ]);
  expect(result.metadata).toEqual({ role: "log", requiresReview: false });
});
test("old sessions without a runtime request retain their legacy outcome", async () => {
  expect(await inspect(complete)).toEqual({ state: "completed", report });
});

test("malformed original structured request cannot fall back to legacy completion", async () => {
  const broken = {
    type: "user/message",
    data: {
      source: { kind: "user" },
      content: [{ type: "text", text: "约束\nINVESTIGATION_INPUT={broken" }],
    },
  };
  const r = await inspect([broken, ...complete]);
  expect(r.state).toBe("incomplete");
});

test("cached coordinator cannot reuse a paid report for a different target set", async () => {
  const { DshInvestigationRunner } = await import(
    "../../packages/investigation/src/runtime/investigation-runner"
  );
  const create = vi.fn();
  const events = [
    user({ role: "coordinator", reviewTargets: [target] }),
    ...complete,
  ];
  const ctx: any = {
    agents: { create },
    sessionPersistence: {
      open: async () => ({
        read: async () => ({ events }),
        close: async () => {},
      }),
    },
  };
  const runner = new DshInvestigationRunner(
    ctx,
    {
      query: async () => ({ rows: [{ status: "settled" }], rowCount: 1 }),
    } as any,
    {} as any,
    { provider: "fixture", model: "fixture" },
  );
  await expect(
    runner.run({
      id: "i",
      scope: {
        project: "p",
        environment: "test",
        version: "v",
        revision: 1,
        timeStart: "2026-11-13T00:00:00Z",
        timeEnd: "2026-11-13T01:00:00Z",
      },
      materials: [],
      role: "coordinator",
      reviewTargets: [{ ...target, role: "code", text: "新的判断" }],
    }),
  ).rejects.toThrow("target binding");
  expect(create).not.toHaveBeenCalled();
});

test("recovery accepts one whole JSON fence but rejects surrounding prose", async () => {
  const fenced = {
    type: "assistant/message",
    data: {
      message: {
        content: [
          {
            type: "text",
            text: "```json\n" + JSON.stringify(report) + "\n```",
          },
        ],
      },
    },
  };
  const end = { type: "turn/end", data: { reason: { kind: "completed" } } };
  expect((await inspect([user({ role: "log" }), fenced, end])).state).toBe(
    "completed",
  );
  fenced.data.message.content[0].text += "\nother explanation";
  expect((await inspect([user({ role: "log" }), fenced, end])).state).toBe(
    "incomplete",
  );
});

test("original classification contract survives later repair messages", async () => {
  const result = await inspect([
    user({
      role: "coordinator",
      reviewTargets: [target],
      reviewContract: "classified-v1",
    }),
    user({ role: "coordinator" }),
    ...complete,
  ]);
  expect(result.metadata?.reviewContract).toBe("classified-v1");
});

test("compact coordinator recovery binds its original source catalog and rejects injected IDs", async () => {
  const source = {
    id: "s1",
    ref: target.evidence[0],
    quote: "代码材料",
    materialName: "code.diff",
  };
  const response = {
    reviews: [
      {
        targetId: target.id,
        verdict: "unresolved",
        evidence: [
          {
            sourceId: "s1",
            relation: "premise",
            reason: "只有前提，未证实因果",
          },
        ],
        nextCheck: "核对运行时证据",
      },
    ],
  };
  const message = (value: unknown) => ({
    type: "assistant/message",
    data: {
      message: { content: [{ type: "text", text: JSON.stringify(value) }] },
    },
  });
  const end = { type: "turn/end", data: { reason: { kind: "completed" } } };
  const request = user({
    role: "coordinator",
    reviewTargets: [target],
    reviewContract: "compact-v1",
    reviewSources: [source],
    omittedReviewSources: 2,
  });
  const recovered = await inspect([request, message(response), end]);
  expect(recovered.state).toBe("completed");
  if (recovered.state === "completed")
    expect(recovered.report.missing.join()).toContain("2 条候选摘录未收录");
  if (recovered.state === "completed")
    expect(recovered.report.hypothesisReviews![0].context![0].sourceKind).toBe(
      "premise",
    );
  response.reviews[0].evidence[0].sourceId = "s9";
  expect(
    (
      await inspect([
        request,
        user({ reviewSources: [{ ...source, id: "s9" }] }),
        message(response),
        end,
      ])
    ).state,
  ).toBe("incomplete");
});

test("keyed recovery cannot promote code-only support into a runtime hypothesis", async () => {
  const source = {
    id: "s1",
    ref: target.evidence[0],
    quote: "timeoutMs=4000",
    materialName: "config.ts",
    materialKind: "code",
  };
  const request = user({
    role: "coordinator",
    reviewTargets: [{ ...target, kind: "hypothesis" }],
    reviewContract: "compact-v2",
    reviewSources: [source],
  });
  const response = (relation: string, verdict: string) => ({
    type: "assistant/message",
    data: {
      message: {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              reviews: {
                [target.id]: {
                  verdict,
                  evidence: [
                    {
                      sourceId: "s1",
                      relation,
                      reason: "只有静态配置，不能证明运行时上限",
                    },
                  ],
                  nextCheck: "核对实际生效与耗时",
                },
              },
            }),
          },
        ],
      },
    },
  });
  const end = { type: "turn/end", data: { reason: { kind: "completed" } } };
  expect(
    (await inspect([request, response("supports", "supported"), end])).state,
  ).toBe("incomplete");
  const valid = await inspect([
    request,
    response("premise", "unresolved"),
    end,
  ]);
  expect(valid.state).toBe("completed");
});
test("worker-v1 recovery enforces original role and fields without rewriting legacy sessions", async () => {
  const reply = (value: unknown) => [
    {
      type: "assistant/message",
      data: {
        message: { content: [{ type: "text", text: JSON.stringify(value) }] },
      },
    },
    { type: "turn/end", data: { reason: { kind: "completed" } } },
  ];
  expect(
    (
      await inspect([
        user({ role: "code", workerContract: "worker-v1" }),
        ...reply(report),
      ])
    ).state,
  ).toBe("completed");
  expect(
    (
      await inspect([
        user({ role: "code", workerContract: "worker-v1" }),
        ...reply({ ...report, hypothesisReviews: [] }),
      ])
    ).state,
  ).toBe("incomplete");
  expect(
    (
      await inspect([
        user({ role: "code" }),
        ...reply({ ...report, hypothesisReviews: [] }),
      ])
    ).state,
  ).toBe("completed");
  expect(
    (
      await inspect([
        user({ role: "coordinator", workerContract: "worker-v1" }),
        ...reply(report),
      ])
    ).state,
  ).toBe("incomplete");
  expect(
    (
      await inspect([
        user({ role: "code", workerContract: "worker-v1" }),
        user({ role: "code" }),
        ...reply({ ...report, hypothesisReviews: [] }),
      ])
    ).state,
  ).toBe("incomplete");
});
test("raw model scope survives inspection until caller validates it", async () => {
  const raw = {
    ...report,
    scope: { environment: "wrong" },
    failures: [{ role: "forged" }],
  };
  const result = await inspect([
    user({ role: "coordinator" }),
    {
      type: "assistant/message",
      data: {
        message: { content: [{ type: "text", text: JSON.stringify(raw) }] },
      },
    },
    { type: "turn/end", data: { reason: { kind: "completed" } } },
  ]);
  expect(result.state).toBe("completed");
  expect((result as any).report.scope).toEqual(raw.scope);
});
