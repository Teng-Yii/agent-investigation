import { test, expect } from "@playwright/test";
import { resolve } from "node:path";
async function create(
  page: any,
  options: { budget?: string; scenario?: string } = {},
) {
  await page.goto("/");
  await page.getByRole("button", { name: "载入合成示例" }).click();
  if (options.budget !== undefined)
    await page.getByLabel("调用额度（微元）").fill(options.budget);
  if (options.scenario)
    await page.getByLabel("模拟情景").selectOption(options.scenario);
  await page.getByRole("button", { name: "开始调查", exact: true }).click();
}
test("materials to cited report, scope correction, confirmed memory and withdrawal", async ({
  page,
}) => {
  await page.goto("/");
  await page
    .getByLabel("上传调查材料")
    .setInputFiles([
      resolve("tests/fixtures/timeout-v42/app.log"),
      resolve("tests/fixtures/timeout-v42/change.diff"),
    ]);
  await page.getByRole("button", { name: "开始调查", exact: true }).click();
  await expect(page.getByTestId("investigation-status")).toHaveText("调查完成");
  await page
    .getByRole("button", { name: "查看证据 1", exact: true })
    .first()
    .click();
  await expect(page.getByTestId("evidence-text")).not.toBeEmpty();
  await page.getByLabel("更正环境").fill("wrong-env");
  await page.getByRole("button", { name: "应用范围更正" }).click();
  await expect(page.getByTestId("investigation-status")).toHaveText("等待补充");
  await page.getByLabel("更正环境").fill("test");
  await page.getByRole("button", { name: "应用范围更正" }).click();
  await expect(page.getByTestId("investigation-status")).toHaveText("调查完成");
  await page
    .getByLabel("人工验证结果")
    .fill("合成演示：只确认示例中出现超时，不确认线上根因");
  await page.getByRole("button", { name: "确认经验" }).click();
  await expect(page.getByTestId("memory-status")).toHaveText("已确认");
  await page.getByRole("button", { name: "撤回经验" }).click();
  await expect(page.getByTestId("memory-status")).toHaveText("已撤回");
  await page.screenshot({
    path: ".research/workbench-verified.png",
    fullPage: true,
  });
});
test("zero budget and unknown charge remain visible without fake success", async ({
  page,
}) => {
  await create(page, { budget: "0" });
  await expect(page.getByTestId("investigation-status")).toHaveText("部分报告");
  await expect(page.getByText("预算不足，尚未调用模型")).toBeVisible();
  await create(page, { scenario: "unknown" });
  await expect(page.getByTestId("investigation-status")).toHaveText(
    "费用待核对",
  );
  await expect(page.getByTestId("unknown-cost")).not.toHaveText("0");
});
test("cancellation stops the actual native agent", async ({ page }) => {
  await create(page, { scenario: "slow" });
  await expect(page.getByTestId("investigation-status")).toHaveText("调查中");
  await page.getByRole("button", { name: "取消调查" }).click();
  await expect(page.getByTestId("investigation-status")).toHaveText("已取消");
});
test("skill upload needs manual enable and can be pinned on creation", async ({
  page,
}) => {
  await page.goto("/");
  await page
    .getByLabel("上传 Skill ZIP")
    .setInputFiles(resolve(".runtime/slow-sql.zip"));
  await expect(page.getByText("slow-sql", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "启用此版本" }).first().click();
  await page.getByRole("button", { name: "载入合成示例" }).click();
  await page.getByLabel("调查 Skill").selectOption({ label: "slow-sql / 1" });
  await page.getByRole("button", { name: "开始调查", exact: true }).click();
  await expect(page.getByTestId("investigation-status")).toHaveText("调查完成");
});
test("mobile evidence and budget remain operable without horizontal overflow", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await create(page);
  await expect(page.getByTestId("investigation-status")).toHaveText("调查完成");
  await page
    .getByRole("button", { name: "查看证据 1", exact: true })
    .first()
    .click();
  await expect(page.getByTestId("evidence-text")).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
});
test("cross-origin writes are refused", async ({ request }) => {
  const r = await request.post("/api/investigations", {
    headers: { origin: "https://untrusted.example" },
    data: {},
  });
  expect(r.status()).toBe(403);
});
test("replacement logs continue the same investigation in the corrected environment", async ({
  page,
}) => {
  await create(page);
  await expect(page.getByTestId("investigation-status")).toHaveText("调查完成");
  await page.getByLabel("更正环境").fill("new-env");
  await page.getByRole("button", { name: "应用范围更正" }).click();
  await expect(page.getByTestId("investigation-status")).toHaveText("等待补充");
  await page
    .getByLabel("替换调查材料")
    .setInputFiles(resolve("tests/fixtures/timeout-v42/app.log"));
  await page.getByRole("button", { name: "替换材料并继续" }).click();
  await expect(page.getByTestId("investigation-status")).toHaveText("调查完成");
  await expect(page.getByLabel("更正环境")).toHaveValue("new-env");
});
test("explicit increase continues a zero-budget investigation without a new record", async ({
  page,
}) => {
  await create(page, { budget: "0" });
  await expect(page.getByTestId("investigation-status")).toHaveText("部分报告");
  await page.getByLabel("新的总额度（微元）").fill("200000");
  await page.getByRole("button", { name: "确认增加额度并继续" }).click();
  await expect(page.getByTestId("investigation-status")).toHaveText("调查完成");
});
test("billion context runs an isolated metered investigation", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "载入合成示例" }).click();
  await page.getByLabel("上下文模式").selectOption("billion");
  await page.getByRole("button", { name: "开始调查", exact: true }).click();
  await expect(page.getByTestId("investigation-status")).toHaveText(
    "调查完成",
    { timeout: 20000 },
  );
  await expect(page.getByText(/最近读取.*billion-context/)).toBeVisible();
  await expect(page.getByTestId("unknown-cost")).toHaveText("0");
});
test("catalog evaluation records an explicit failing rubric without automatic success", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByLabel("评测案例").selectOption("missing-evidence");
  await page.getByLabel("实验组").selectOption("B1");
  await page.getByRole("button", { name: "运行所选评测" }).click();
  await expect(page.getByTestId("evaluation-state")).toHaveText(
    "评测执行结束",
    { timeout: 15000 },
  );
  await page.getByLabel("审核人", { exact: true }).fill("E2E 模拟审核");
  await page
    .getByLabel("评分依据")
    .fill("模拟审核：未验证真实质量，所有项目保持不通过。");
  await page.getByRole("button", { name: "保存人工评分" }).click();
  await expect(page.getByText(/评分：本次审核未通过/)).toBeVisible();
});
test("unknown fee reconciliation requires draft and separate explicit confirmation", async ({
  page,
}) => {
  await create(page, { scenario: "unknown" });
  await expect(page.getByTestId("investigation-status")).toHaveText(
    "费用待核对",
  );
  await page.getByText("未知费用人工核对", { exact: true }).click();
  await page.getByRole("button", { name: "读取待核对请求" }).click();
  await page
    .getByLabel("待核对请求", { exact: true })
    .selectOption({ index: 1 });
  await page.getByLabel("确认实际费用（微元）").fill("30");
  await page.getByLabel("费用核对人").fill("E2E模拟操作者");
  await page.getByLabel("账单或回执编号").fill("synthetic-e2e-receipt");
  await page.getByLabel("核对说明").fill("仅为模拟回执，非真实供应商账单");
  await page.getByRole("button", { name: "保存核对草稿" }).click();
  await expect(
    page.getByRole("button", { name: "确认核销此请求" }),
  ).toBeDisabled();
  await page.getByLabel("我已核对上述金额和回执").check();
  await page.getByRole("button", { name: "确认核销此请求" }).click();
  await expect(
    page.getByText("已记录人工核销；不会自动重新调用模型。"),
  ).toBeVisible();
});
test("cancel billion worker after dispatch retains unknown fees", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "载入合成示例" }).click();
  await page.getByLabel("上下文模式").selectOption("billion");
  await page.getByLabel("模拟情景").selectOption("slow");
  await page.getByRole("button", { name: "开始调查", exact: true }).click();
  await expect
    .poll(
      async () =>
        Number(
          await page
            .locator(".budget > div")
            .nth(1)
            .locator("strong")
            .textContent(),
        ),
      { timeout: 15000 },
    )
    .toBeGreaterThan(0);
  await page.getByRole("button", { name: "取消调查" }).click();
  await expect(page.getByTestId("investigation-status")).toHaveText("已取消");
  await expect
    .poll(async () =>
      Number(await page.getByTestId("unknown-cost").textContent()),
    )
    .toBeGreaterThan(0);
});
test("real-mode presentation labels bounds and hides simulation controls using fixture bootstrap", async ({
  page,
}) => {
  await page.route("**/api/bootstrap", async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({
      response,
      json: {
        ...body,
        mode: "real",
        runtime: {
          mode: "real",
          billingBasis: "peak-price-upper-bound",
          models: ["deepseek-flash"],
          defaultRunUnits: "10000000",
          totalUnits: "10000000",
          maxCalls: 4,
          expiresAt: "2099-01-01T00:00:00Z",
          experimentId: "fixture-no-spending",
        },
      },
    });
  });
  await page.goto("/");
  await expect(
    page.getByText("真实 DeepSeek · 授权额度内", { exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel("模拟情景")).toHaveCount(0);
  await expect(page.getByLabel("调用额度（微元）")).toHaveValue("10000000");
  await expect(page.getByText(/本次总上限 10 元，最多 4 次调用/)).toBeVisible();
});

test("server provenance stays separate from material claims in page and export", async ({
  page,
}) => {
  await create(page);
  await expect(page.getByTestId("investigation-status")).toHaveText("调查完成");
  const panel = page.getByTestId("provenance-panel");
  await expect(panel).toContainText("每句话是否得到引用支持，尚未审核");
  await expect(
    panel.getByRole("heading", { name: "历史线索", exact: true }),
  ).toBeVisible();
  await expect(
    panel.getByRole("heading", { name: "工具执行记录", exact: true }),
  ).toBeVisible();
  await expect(panel).toContainText("不等于被采用");
  const href = await page
    .getByRole("link", { name: "导出报告" })
    .getAttribute("href");
  const response = await page.request.get(href!);
  expect(response.ok()).toBe(true);
  const text = await response.text();
  expect(text).toContain("逐句支持度尚未审核");
  expect(text).toContain("工具记录（来自Session事件");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(panel).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
});

test("saved-output replay shows local scope and withheld judgments in page and export", async ({
  page,
}) => {
  const { replayQuality } = await import("../support/quality-replay");
  const result = await replayQuality("investigation_e2e");
  await page.goto("/");
  await page
    .getByRole("button", { name: /离线回放：已保存的真实 Flash/ })
    .click();
  await expect(page.getByTestId("investigation-status")).toHaveText("部分报告");
  const panel = page.getByTestId("report-review-panel");
  await expect(
    panel.getByRole("heading", { name: "角色局部核查记录" }),
  ).toBeVisible();
  await expect(
    panel.getByRole("heading", { name: "未采用的原始判断" }),
  ).toBeVisible();
  await panel
    .getByText("代码任务 · 分配材料：change.diff", { exact: true })
    .click();
  await expect(panel).toContainText("缺少日志或追踪材料");
  await expect(panel).toContainText("不代表整个调查缺少代码或日志");
  await panel
    .getByRole("button", { name: "核对未采用判断的引用 1", exact: true })
    .first()
    .click();
  await expect(page.getByTestId("evidence-text")).not.toBeEmpty();
  const response = await page.request.get(
    "/api/investigations/" + result.id + "/report",
  );
  expect(response.ok()).toBe(true);
  const text = await response.text();
  expect(text).toContain("未采用的原始判断");
  expect(text).toContain("角色局部核查记录");
  expect(text).toContain("已归入待验证假设");
  await page.setViewportSize({ width: 390, height: 844 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
});

test("follow-up during active work drains the old job and does not strand queued revision", async ({
  page,
}) => {
  await create(page, { scenario: "slow" });
  await expect
    .poll(async () =>
      Number(
        await page
          .getByLabel("费用账本")
          .locator("strong")
          .nth(1)
          .textContent(),
      ),
    )
    .toBeGreaterThan(0);
  await page
    .getByLabel("补充调查要求")
    .fill("合成测试：取消旧执行后核对新补充要求");
  await page.getByRole("button", { name: "提交补充并继续" }).click();
  await expect(page.getByTestId("investigation-status")).toHaveText(
    "费用待核对",
    { timeout: 15000 },
  );
  await expect(page.getByTestId("unknown-cost")).not.toHaveText("0");
});

test("cross-source review shows target, exact quote and next action separately from verification", async ({
  page,
}) => {
  await create(page);
  await expect(page.getByTestId("investigation-status")).toHaveText("调查完成");
  const panel = page.getByTestId("inquiry-panel");
  await expect(panel).toContainText("h_code_1");
  await expect(panel).toContainText("h_log_1");
  await expect(panel).toContainText("不等于已确认根因");
  await expect(panel).toContainText("下一验证动作");
  await panel
    .getByRole("button", { name: "核对支持引用 1", exact: true })
    .first()
    .click();
  await expect(page.getByTestId("evidence-text")).not.toBeEmpty();
  await expect(page.getByTestId("analysis-assessment")).toContainText("已结束");
  await expect(page.getByTestId("analysis-assessment")).toContainText(
    "未人工核实",
  );
  const url = await page
    .getByRole("link", { name: "导出报告" })
    .getAttribute("href");
  const body = await (await page.request.get(url!)).text();
  expect(body).toContain("假设交叉评议");
  expect(body).toContain("下一验证");
});
test("opening evidence moves focus to the excerpt and Escape returns it to the citation", async ({
  page,
}) => {
  await create(page);
  await expect(page.getByTestId("investigation-status")).toHaveText("调查完成");
  const citation = page
    .getByRole("button", { name: "查看证据 1", exact: true })
    .first();
  await citation.click();
  const panel = page.getByRole("region", { name: "来源证据" });
  await expect(page.getByTestId("evidence-text")).not.toBeEmpty();
  await expect(panel).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(citation).toBeFocused();
});
