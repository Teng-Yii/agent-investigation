import { expect, test } from "@playwright/test";
import { writeFile } from "node:fs/promises";
import { capture } from "../support/tutorial-capture.js";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { withNativeDsh } from "../support/native-dsh-web.js";

test.use({
  viewport: { width: 1440, height: 1000 },
  deviceScaleFactor: 1,
  trace: "off",
});
const question = "订单请求 r418 超时，主要时间花在队列等待还是执行？";
const followup = "请核对同一请求的执行时间，并给出可点击的原文。";
const sourceName = "订单队列状态";

test("managed workbench and DSH share a model, cited evidence, continuation and native-currency costs", async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(150000);
  const origin = new URL(baseURL!).origin;
  // This test creates training records and calls a classroom-only endpoint. A normal workstation cannot opt in.
  if (origin !== "http://127.0.0.1:4331")
    throw Error("Requires the managed classroom fixture on port 4331");
  const platform = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    res.end(
      "request_id=r418 queue_ms=2891 execute_ms=43 total_ms=3003\n教学数据 · 订单网关\n",
    );
  });
  await new Promise<void>((done) => platform.listen(0, "127.0.0.1", done));
  try {
    await page.goto(origin);
    await expect(page.getByRole("heading", { name: "选择项目" })).toBeVisible();
    await page
      .getByRole("button", { name: "进入 个人项目", exact: true })
      .click();
    const model = page.getByRole("combobox", { name: "调查模型", exact: true });
    await expect(model).toHaveValue("training-flash");
    await expect(page.getByText("模拟模式", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = page.getByRole("dialog", { name: "设置" });
    const installation = settings.locator(".installation");
    const defaultRow = installation
      .locator(".install-route summary")
      .filter({ hasText: "默认" });
    await defaultRow.click();
    await capture(page, "install-settings", [
      [defaultRow, "展开默认模型，核对协议及凭据状态"],
      [
        installation
          .locator(".install-route[open]")
          .getByText("凭据引用", { exact: true }),
        "只显示环境变量名称",
      ],
      [
        installation.getByText("共享预算上限", { exact: true }),
        "核对各币种额度和调用上限",
      ],
    ]);
    await settings.getByRole("button", { name: "完成", exact: true }).click();
    await model.selectOption("training-alt");
    await expect(model).toHaveValue("training-alt");
    await model.selectOption("training-flash");
    await page
      .getByRole("button", { name: "选择调查对象", exact: true })
      .click();
    const sources = page.getByRole("dialog", { name: "调查对象", exact: true });
    await sources
      .getByRole("button", { name: "新增对象", exact: true })
      .click();
    const add = page.getByRole("dialog", { name: "新增调查对象" });
    await add.getByLabel("对象类型").selectOption("web");
    await add.getByLabel("对象名称（选填）").fill(sourceName);
    await add
      .getByLabel("平台或接口地址")
      .fill(
        `http://127.0.0.1:${(platform.address() as AddressInfo).port}/status`,
      );
    const save = add.getByRole("button", { name: "保存对象", exact: true });
    await capture(page, "source-setup", [
      [add.getByLabel("对象类型"), "选择平台网页或只读 API"],
      [add.getByLabel("平台或接口地址"), "填写授权读取的状态页地址"],
      [save, "保存后回到调查对象列表"],
    ]);
    await save.click();
    await sources.getByLabel("允许本次调查读取：" + sourceName).check();
    await sources.getByRole("button", { name: "完成", exact: true }).click();
    const problem = page.getByLabel("描述问题", { exact: true });
    await problem.fill(question);
    const start = page.getByRole("button", { name: "开始调查", exact: true });
    await capture(page, "workbench-question", [
      [model, "核对本次使用的模型"],
      [problem, "说明待查对象及需要比较的指标"],
      [start, "保存范围，发起调查"],
    ]);
    await start.click();
    const citation = page.getByRole("button", { name: /查看引用：/ }).first();
    await expect(citation).toBeVisible({ timeout: 45000 });
    const reportUrl = page.url();
    expect(reportUrl).toContain("/#investigation/");
    await citation.scrollIntoViewIfNeeded();
    await capture(page, "workbench-result", [
      [page.locator(".result-lead").first(), "先读报告状态"],
      [citation, "点击事实后的材料行号核对证据"],
    ]);
    await citation.click();
    const evidence = page.getByRole("complementary", { name: "证据详情" });
    await expect(
      evidence.locator(".code-line.highlight").first(),
    ).toContainText("queue_ms=2891 execute_ms=43");
    await capture(page, "workbench-evidence", [
      [
        evidence.getByRole("heading", { name: "证据原文" }),
        "核对证据版本和来源",
      ],
      [
        evidence.getByText(/queue_ms=2891/).last(),
        "比较同一请求的队列等待与执行时间",
      ],
    ]);
    await evidence.getByRole("button", { name: "关闭证据" }).click();
    const costs = page.getByRole("region", { name: "调查费用" });
    await expect(costs).toContainText("CNY");
    const billToggle = costs.locator("summary");
    await billToggle.click();
    await expect(costs.locator(".billing-attempts li").first()).toBeVisible();
    await costs
      .locator(".billing-summary")
      .evaluate((element) =>
        element.scrollIntoView({ block: "start", behavior: "instant" }),
      );
    await capture(page, "workbench-billing", [
      [costs.locator(".billing-summary").first(), "比较本轮与调查累计金额"],
      [costs.locator(".token-breakdown"), "按未缓存输入、缓存和输出查看用量"],
      [
        costs.locator(".bill-item-heading").first(),
        "逐笔查看模型、原币单价和价格版本",
      ],
    ]);
    await billToggle.click();
    const next = page.getByLabel("继续追问", { exact: true });
    await next.fill(followup);
    const send = page.getByRole("button", { name: "继续调查", exact: true });
    await capture(page, "workbench-followup", [
      [next, "补充要验证的问题"],
      [send, "沿用同一调查和原有模型继续取证"],
    ]);
    await send.click();
    await expect(page.getByText(/范围 r2/).first()).toBeVisible({
      timeout: 45000,
    });
    await expect(citation).toBeVisible({ timeout: 45000 });
    await withNativeDsh(4331, async (entryUrl) => {
      const dsh = await context.newPage();
      const clientErrors: string[] = [];
      dsh.on("pageerror", (error) => clientErrors.push(error.message));
      const reads: unknown[] = [];
      dsh.on("response", async (response) => {
        if (!response.url().endsWith("/api/investigationWorkbench/request"))
          return;
        const input = response.request().postDataJSON()?.payload?.args?.input;
        if (
          !input?.path?.includes("/investigations/") ||
          input.data !== undefined
        )
          return;
        try {
          const rpc = (await response.json()).result;
          reads.push({
            get: input.path,
            status: rpc?.value?.status,
            rev: rpc?.value?.scope?.revision,
            facts: rpc?.value?.report?.facts?.length,
            error: rpc?.error?.code,
          });
        } catch {
          /* A closing browser can cancel the read. */
        }
      });
      await dsh.goto(entryUrl);
      await dsh
        .getByRole("dialog", { name: "Preview Notice" })
        .getByRole("button", { name: "Continue" })
        .click();
      await dsh
        .getByRole("dialog", { name: "Get started" })
        .getByRole("button", { name: "Close" })
        .click();
      const toggle = dsh.getByRole("button", { name: "调查助手", exact: true });
      await capture(dsh, "dsh-entry", [
        [toggle, "在 DSH 输入框上方展开调查助手"],
      ]);
      await toggle.click();
      const dock = dsh.getByRole("region", { name: "工作台调查" });
      const projectPicker = dock.getByRole("combobox", {
        name: "项目",
        exact: true,
      });
      await projectPicker.selectOption({ label: "个人项目" });
      await expect(
        dock.getByRole("combobox", { name: "调查模型", exact: true }),
      ).toHaveValue("training-flash");
      await dock
        .getByRole("combobox", { name: "调查模型", exact: true })
        .selectOption("training-alt");
      await dock.getByLabel("调查问题").fill(question);
      await dock
        .getByRole("checkbox", { name: new RegExp(sourceName) })
        .check();
      await dock.getByRole("button", { name: "核对调查范围" }).click();
      const confirm = dock.getByRole("button", { name: "确认开始调查" });
      await confirm.scrollIntoViewIfNeeded();
      await capture(dsh, "dsh-start", [
        [dock.locator(".iw-review"), "复核环境、已选来源及调查模型"],
        [confirm, "确认后开始取证"],
      ]);
      await confirm.click();
      const link = dock.getByRole("link", { name: "打开完整工作台" });
      const ref = dock.locator('a[href*="?scope=1&fact="]').first();
      try {
        await expect(ref).toBeVisible({ timeout: 45000 });
      } catch (error) {
        // This fixture contains synthetic data only. Preserve the actual client state on failure.
        await writeFile(
          test.info().outputPath("native-panel.json"),
          JSON.stringify(
            { dock: await dock.innerText(), errors: clientErrors, reads },
            null,
            2,
          ),
        );
        throw error;
      }
      await expect(
        dock.getByRole("region", { name: "调查费用" }),
      ).toContainText("USD");
      await ref.scrollIntoViewIfNeeded();
      await capture(dsh, "dsh-result", [
        [link, "在独立工作台查看同一报告"],
        [ref, "核对这条发现的引用原文"],
        [
          dock.getByRole("region", { name: "调查费用" }),
          "本轮与累计费用来自同一账本",
        ],
      ]);
      await dock
        .getByRole("button", { name: "接续已有调查", exact: true })
        .click();
      const paste = dock.getByLabel("调查报告链接");
      await paste.fill(reportUrl);
      const resume = dock.getByRole("button", {
        name: "打开这条调查",
        exact: true,
      });
      await capture(dsh, "dsh-resume", [
        [paste, "粘贴独立工作台的报告地址"],
        [resume, "接回这条调查及它的证据和账本"],
      ]);
      await resume.click();
      await expect(link).toHaveAttribute("href", reportUrl);
      await expect(
        dock.getByRole("region", { name: "调查费用" }),
      ).toContainText("CNY");
      await expect(
        dock.locator('a[href*="?scope=2&fact="]').first(),
      ).toBeVisible({ timeout: 45000 });
      await expect(
        dock.getByRole("region", { name: "调查费用" }),
      ).toContainText("调查累计");
      await dsh.close();
    });
  } finally {
    await new Promise<void>((done) => platform.close(() => done()));
  }
});
