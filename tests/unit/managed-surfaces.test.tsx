import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { BillingPanel } from "../../packages/investigation/src/web/personal/billing-view.js";
import { Installation } from "../../packages/investigation/src/web/personal/installation.js";
import { RoutePicker } from "../../packages/investigation/src/web/personal/model-selection.js";
import { continuationBlock } from "../../packages/investigation/src/web/personal/api.js";
import { startNewInvestigation } from "../../packages/investigation/src/web/personal/composer.js";
import { DraftEditor } from "../../packages/investigation/src/web/personal/draft.js";

const configured = {
  id: "gpt",
  label: "GPT 订单调查",
  provider: "OpenAI",
  model: "training",
  protocol: "openai-responses",
  currency: "USD",
  available: true,
};
const modelCatalog = {
  defaultId: "gpt",
  routes: [
    configured,
    {
      ...configured,
      id: "offline",
      label: "备用模型",
      available: false,
      reason: "价格已过期",
    },
  ],
};
const totals = {
  settled: "6730",
  upperBound: "8500",
  reserved: "100",
  unknown: "450",
  calls: 2,
  upperBoundCalls: 1,
  tokens: {
    input: 155,
    cacheRead: 200,
    cacheWrite: 80,
    output: 92,
    reasoning: 15,
  },
  missingUsageCalls: 1,
};
describe("managed investigation surfaces", () => {
  it("keeps draft preparation available while the admin sets up the first model", () => {
    const render = (canWrite: boolean, setup: boolean) =>
      renderToStaticMarkup(
        createElement(DraftEditor, {
          project: {
            id: "p",
            name: "本机",
            role: canWrite ? "admin" : "viewer",
          },
          scope: {
            environment: "local",
            version: "v1",
            timeStart: "2026-01-01T00:00",
          },
          draftCounter: 0,
          starting: false,
          changeScope: vi.fn(),
          canWrite,
          canStart: false,
          modelEnabled: false,
          catalog: { defaultId: null, routes: [] },
          routeId: "",
          onRoute: vi.fn(),
          onSetup: setup ? vi.fn() : undefined,
          sources: [],
          basis: [],
          onConnections: vi.fn(),
          onBasis: vi.fn(),
          onRemoveSource: vi.fn(),
          onRemoveBasis: vi.fn(),
          onEvidence: vi.fn(),
          onSubmit: vi.fn(),
        }),
      );
    const admin = render(true, true);
    expect(admin).toMatch(/<button[^>]*>配置模型<\/button>/);
    expect(admin).not.toContain("<select");
    expect(admin).toMatch(/<textarea id="question"(?![^>]*disabled)/);
    expect(admin).toMatch(/<button class="primary" type="submit" disabled/);
    expect(render(true, false)).toContain("请联系");
    expect(render(false, false)).not.toContain('id="question"');
  });
  it("posts only the chosen route on the standalone start endpoint and pins no client-controlled budget", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (k: string) => store.get(k),
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    });
    const fetcher = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: "created" }), {
          headers: { "content-type": "application/json" },
        }),
    );
    vi.stubGlobal("fetch", fetcher);
    try {
      await startNewInvestigation({
        identity: {
          user: { id: "u", username: "u", display_name: "U", is_admin: false },
          csrf: "test",
          modelMode: "real",
          modelEnabled: true,
        },
        workspace: {
          projectId: "p",
          projects: [],
          demoPeriod: null,
          modelCatalog,
        },
        projectId: "p",
        scope: {
          environment: "local",
          version: "v1",
          timeStart: "2026-01-01T00:00:00Z",
        },
        existing: { incidentId: "i", materialIds: [] },
        question: "查本次超时",
        pending: [],
        saved: new Map(),
        sources: [],
        basis: [],
        preferences: {
          routeId: "gpt",
          memoryEnabled: true,
          cooperationEnabled: true,
          period: "not-authorized",
          budgetYuan: "999",
        },
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
      const [url, init] = fetcher.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(url).toBe("/api/team/personal/investigations");
      const payload = JSON.parse(String(init.body));
      expect(payload.routeId).toBe("gpt");
      expect(payload).not.toHaveProperty("period");
      expect(payload).not.toHaveProperty("budgetUnits");
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("permits continuation only with that record's original available route on a managed install", () => {
    expect(continuationBlock(modelCatalog, { routeId: "gpt" })).toBeUndefined();
    expect(continuationBlock(modelCatalog, { routeId: "offline" })).toBe(
      "价格已过期",
    );
    expect(continuationBlock(modelCatalog, { routeId: "removed" })).toContain(
      "原调查模型",
    );
    expect(
      continuationBlock(modelCatalog, { budgetIsSynthetic: true }),
    ).toContain("历史模拟");
    expect(
      continuationBlock(undefined, { budgetIsSynthetic: true }),
    ).toBeUndefined();
  });
  it("disables unqualified routes and identifies the selected model, protocol and currency", () => {
    const html = renderToStaticMarkup(
      createElement(RoutePicker, {
        catalog: modelCatalog,
        value: "gpt",
        onChange: () => {},
      }),
    );
    expect(html).toContain("调查模型");
    expect(html).toMatch(/<option[^>]*disabled[^>]*>备用模型/);
    expect(html).toContain("GPT 订单调查（默认）");
    expect(html).toContain("USD 计价");
    expect(html).toContain("openai-responses");
  });
  it("renders only installer projection fields and separates currency budgets", () => {
    const workspace = {
      projectId: "p",
      projects: [],
      demoPeriod: null,
      modelCatalog,
    };
    expect(
      renderToStaticMarkup(createElement(Installation, { workspace })),
    ).toBe("");
    const html = renderToStaticMarkup(
      createElement(Installation, {
        workspace: {
          ...workspace,
          installation: {
            configPath: "config/route.json",
            routes: [
              {
                id: "gpt",
                baseUrl: "https://example.org/v1",
                credentialReady: true,
                credentialEnv: "GPT_MODEL_KEY",
                priceSource: "published",
                priceVersion: "v2",
                secretValue: "NEVER_RENDER",
              },
            ],
            budgets: [
              {
                currency: "USD",
                maxCalls: 5,
                totalUnits: "1555500",
                runUnits: "1200000",
              },
            ],
          },
        } as any,
      }),
    );
    for (const key of [
      "1.5555",
      "1.2",
      "USD",
      "GPT_MODEL_KEY",
      "config/route.json",
      "https://example.org/v1",
    ]) {
      expect(html).toContain(key);
    }
    expect(html).not.toContain("NEVER_RENDER");
  });
  it("shows original monetary units, round and cumulative costs, unknown and historical call evidence", () => {
    const run = {
      budgetIsSynthetic: false,
      billing: {
        currency: "USD",
        unitScale: 6,
        current: { ...totals, calls: 1, settled: "2450" },
        total: totals,
        attempts: [
          {
            id: "a",
            revision: null,
            kind: "investigation",
            model: "custom-01",
            provider: "local",
            at: "2026-11-20T01:00:00Z",
            status: "unknown",
            amount: null,
            maximum: "450",
            upperBound: null,
            usage: null,
            basis: "unavailable",
            rates: null,
            priceVersion: null,
            priceSource: null,
          },
        ],
      },
    };
    const render = (detailed: boolean) =>
      renderToStaticMarkup(
        createElement(BillingPanel, { run: run as any, detailed }),
      );
    for (const text of [
      "本轮",
      "0.00245 USD",
      "0.00673 USD",
      "0.00045 USD",
      "按上界核算",
      "缺少用量",
    ])
      expect(render(false)).toContain(text);
    const full = render(true);
    for (const text of [
      "custom-01",
      "历史轮次未记录",
      "未缓存输入",
      "缓存读取",
      "输出",
      "用量未记录",
      "待核对",
    ])
      expect(full).toContain(text);
    expect(render(false)).not.toContain("custom-01");
  });
});
