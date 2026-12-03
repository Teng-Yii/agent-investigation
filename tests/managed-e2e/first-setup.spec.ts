import { expect, test } from "@playwright/test";
import { capture } from "../support/tutorial-capture.js";

test.use({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1 });

test("本机直接进入，先备好问题与材料，再经首次配置启动同一草稿", async ({
  page,
  request,
  baseURL,
}) => {
  expect(baseURL).toBe("http://127.0.0.1:14339");
  const counter = async () =>
    (
      await (
        await request.get("http://127.0.0.1:14338/test/request-count")
      ).json()
    ).count;
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "选择项目", exact: true }),
  ).toBeVisible();
  await page
    .getByRole("button", { name: "进入 个人项目", exact: true })
    .click();
  const setup = page.getByRole("button", { name: "配置模型", exact: true });
  await expect(setup).toBeVisible();
  await capture(page, "first-use-home", [
    [setup, "首次使用时，点这里配置模型。"],
    [
      page.getByRole("button", { name: "选择调查对象", exact: true }),
      "也可以先选调查对象，再添加资料。",
    ],
  ]);
  await expect(
    page.getByRole("button", { name: "登录", exact: true }),
  ).toHaveCount(0);
  const issue = page.getByLabel("描述问题", { exact: true });
  await issue.fill("课堂验收：本地队列为何出现等待？");
  const start = page.getByRole("button", { name: "开始调查", exact: true });
  await expect(start).toBeDisabled();
  await page.getByRole("button", { name: "选择调查对象", exact: true }).click();
  const targets = page.getByRole("dialog", { name: "调查对象", exact: true });
  await expect(targets).toBeVisible();
  await targets.getByRole("button", { name: "完成", exact: true }).click();
  await page.getByRole("button", { name: "补充资料", exact: true }).click();
  const evidence = page.getByRole("dialog", { name: "补充资料", exact: true });
  await evidence.getByLabel("资料名称").fill("练习日志");
  await evidence
    .getByLabel("资料内容")
    .fill("request=teaching queue_ms=2891 execute_ms=43");
  await evidence.getByRole("button", { name: "添加到调查" }).click();
  await setup.click();
  const form = page.getByRole("dialog", { name: "配置模型", exact: true });
  await capture(page, "model-wizard", [
    [
      form.getByRole("combobox", { name: "服务商", exact: true }),
      "选择服务商，核对模型 ID。",
    ],
    [
      form.getByLabel("API Key", { exact: true }),
      "密钥只在本机填写，也可选择服务环境已有的凭据。",
    ],
  ]);
  await capture(page, "model-wizard-budget", [
    [
      form.getByLabel("工作台总额度（CNY）", { exact: true }),
      "填写自己的总额度、每条调查的额度与调用次数。",
    ],
    [
      form.getByRole("button", { name: "保存配置", exact: true }),
      "核对价格和预算，再保存。保存本身不会调用模型。",
    ],
  ]);
  await form
    .getByRole("combobox", { name: "服务商", exact: true })
    .selectOption("gateway");
  await form.getByLabel("模型 ID").fill("training-flash");
  await form.getByLabel("接口地址").fill("http://127.0.0.1:14338");
  await form
    .getByRole("combobox", { name: "接口协议", exact: true })
    .selectOption("anthropic-messages");
  await form
    .getByLabel("API Key", { exact: true })
    .fill("test-first-setup-internal-only");
  await form
    .getByLabel("价格来源网址")
    .fill("https://example.test/training-prices");
  await form
    .getByRole("combobox", { name: "计价币种", exact: true })
    .selectOption("CNY");
  for (const [name, value] of [
    ["未缓存输入", "2"],
    ["输出", "8"],
    ["缓存读取", "0.04"],
    ["缓存写入", "2"],
    ["最大输入 tokens", "32000"],
    ["最大输出 tokens", "4096"],
    ["工作台总额度（CNY）", "10"],
    ["单次调查额度（CNY）", "3"],
    ["调用次数上限", "25"],
  ]) {
    await form.getByLabel(name, { exact: true }).fill(value);
  }
  await form.locator("input[name=priceConfirmed]").check();
  await form.getByRole("button", { name: "保存配置", exact: true }).click();
  await expect(form.getByText(/已可用于调查/)).toBeVisible({ timeout: 55000 });
  expect(await counter()).toBe(0);
  await form.getByRole("button", { name: "返回调查", exact: true }).click();
  await expect(issue).toHaveValue("课堂验收：本地队列为何出现等待？");
  await expect(
    page.getByRole("button", { name: /练习日志/ }).first(),
  ).toBeVisible();
  await expect(start).toBeEnabled();
  await start.click();
  await expect(
    page.getByRole("button", { name: /查看引用：/ }).first(),
  ).toBeVisible({ timeout: 45000 });
  expect(await counter()).toBeGreaterThan(0);
});
