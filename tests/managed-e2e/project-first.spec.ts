import { test, expect, type Page } from "@playwright/test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capture } from "../support/tutorial-capture.js";

test.use({
  viewport: { width: 1440, height: 1000 },
  deviceScaleFactor: 1,
  trace: "off",
});
const button = (p: Page, name: string) =>
  p.getByRole("button", { name, exact: true });
async function projectResources(p: Page, section: string) {
  await button(p, "项目资料").click();
  await p
    .getByRole("dialog", { name: "项目资料", exact: true })
    .getByRole("button", { name: section, exact: true })
    .click();
}
async function globalSettings(p: Page) {
  await button(p, "设置").click();
  await p
    .getByRole("dialog", { name: "设置", exact: true })
    .getByRole("button", { name: "全局记忆", exact: true })
    .click();
}
async function newProject(p: Page, name: string, repository?: string) {
  await button(p, "添加项目").click();
  const modal = p.getByRole("dialog", { name: "新建项目", exact: true });
  if (repository) {
    await modal.getByLabel("仓库目录（选填）").fill(repository);
    await expect(modal.getByLabel("项目名称")).toHaveValue("orders");
  }
  await modal.getByLabel("项目名称").fill(name);
  await modal.getByRole("button", { name: "创建项目", exact: true }).click();
  await expect(modal).toBeHidden();
  await expect(p.locator(".current-project")).toHaveText(name);
}
test("项目分组、仓库和规则，以及人工整理的跨项目方法", async ({
  page,
  baseURL,
}) => {
  expect(baseURL).toBe("http://127.0.0.1:4331");
  const root = await mkdtemp(join(tmpdir(), "project-first-"));
  const repo = join(root, "orders");
  const first = "课堂订单项目",
    second = "课堂支付项目",
    privateText = "仅订单项目核实的上下文 ZX-41",
    method = "分开核对排队与执行耗时";
  const runQuestion = "订单项目的限时配置是什么？";
  try {
    await mkdir(repo);
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
        cwd: repo,
        stdio: "ignore",
      });
    git("init", "--template=");
    await writeFile(
      join(repo, "orders.ts"),
      "export const orderTimeoutMs = 3000;\n",
    );
    git("add", "orders.ts");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "fixture",
    );
    await page.goto("/");
    await expect(
      page.getByRole("heading", { name: "选择项目", exact: true }),
    ).toBeVisible();
    await expect(page.locator(".local-profile")).toHaveCount(0);
    await capture(page, "project-picker", [
      [page.getByRole("heading", { name: "选择项目" }), "第一次打开先选项目。"],
      [button(page, "新建项目"), "可以从代码仓库创建，也可以创建空项目。"],
    ]);
    await newProject(page, first, repo);
    await expect(page.locator(".input-chips")).toContainText("orders");
    await projectResources(page, "仓库外的背景与排查约定");
    const basis = page.getByRole("dialog", { name: "仓库外的背景与排查约定" });
    await basis.getByRole("button", { name: "添加背景或约定" }).click();
    await basis.getByLabel("名称").fill("先核对实际部署版本");
    await basis
      .getByRole("combobox", { name: "类型" })
      .selectOption("procedure");
    await basis
      .getByLabel("内容")
      .fill("请先核对现网实际版本，再对比本地代码。");
    await basis.getByRole("button", { name: "保存", exact: true }).click();
    await basis.getByRole("button", { name: "完成", exact: true }).click();
    await expect(page.getByText(/已应用\s*0\s*条项目规则/)).toBeVisible();
    await button(page, `在 ${first} 新建调查`).click();
    await expect(page.getByText(/已应用\s*1\s*条项目规则/)).toBeVisible();
    await page.getByLabel("描述问题", { exact: true }).fill(runQuestion);
    await capture(page, "project-draft", [
      [button(page, "项目资料"), "维护仓库外的说明、排查约定和项目记忆。"],
      [button(page, "选择调查对象"), "提交前核对本次允许读取的来源。"],
      [page.getByText(/已应用\s*1\s*条项目规则/), "查看当前环境使用的规则。"],
    ]);
    await button(page, "开始调查").click();
    await expect(
      page.getByRole("button", { name: /查看引用：/ }).first(),
    ).toBeVisible({ timeout: 45000 });
    const original = page.url();
    await button(page, "存为调查记忆").click();
    const remember = page.getByRole("dialog", { name: "存为调查记忆" });
    await remember.getByRole("button", { name: "读取待确认报告" }).click();
    await remember.getByLabel("人工核实结果").fill(privateText);
    await remember.getByRole("button", { name: "确认并保存记忆" }).click();
    await expect(remember).toBeHidden();
    await projectResources(page, "项目记忆");
    const pm = page.getByRole("dialog", { name: "项目记忆", exact: true });
    await expect(pm).toContainText(privateText);
    await pm.getByRole("button", { name: "提升为全局记忆" }).click();
    const promote = page.getByRole("dialog", { name: "提升为全局记忆" });
    await expect(promote.getByLabel("通用方法")).toHaveValue("");
    await promote.getByLabel("记忆标题").fill("拆开耗时");
    await promote.getByLabel("通用方法").fill(method);
    await promote.getByRole("button", { name: "预览跨项目内容" }).click();
    await expect(promote).not.toContainText(privateText);
    await capture(page, "promote-memory", [
      [
        promote.getByRole("heading", { name: "跨项目使用预览" }),
        "只有这份预览的标题和方法会跨项目使用。",
      ],
      [promote.getByRole("button", { name: "确认提升" }), "核对后再确认。"],
    ]);
    await promote.getByRole("button", { name: "确认提升" }).click();
    await pm.getByRole("button", { name: "完成" }).click();
    await newProject(page, second);
    await expect(
      page.getByText("尚未选择调查对象", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText(/已应用\s*0\s*条项目规则/)).toBeVisible();
    await projectResources(page, "项目记忆");
    await expect(pm).not.toContainText(privateText);
    await pm.getByRole("button", { name: "完成" }).click();
    await globalSettings(page);
    const global = page.getByRole("dialog", { name: "全局记忆", exact: true });
    await expect(global).toContainText(method);
    await expect(global).not.toContainText(privateText);
    await global.getByRole("button", { name: "新增全局记忆" }).click();
    const manual = page.getByRole("dialog", { name: "新增全局记忆" });
    await manual.getByLabel("记忆标题").fill("统一时间");
    await manual
      .getByLabel("通用方法")
      .fill("比较记录前先确认时区与采样区间。");
    await manual.getByRole("button", { name: "预览跨项目内容" }).click();
    await manual.getByRole("button", { name: "保存全局记忆" }).click();
    await expect(global).toContainText("统一时间");
    await global.getByRole("button", { name: "停用：统一时间" }).click();
    await expect(
      global.getByRole("button", { name: "启用：统一时间" }),
    ).toBeVisible();
    await global.getByRole("button", { name: "完成" }).click();
    await page.reload();
    await expect(page.locator(".current-project")).toHaveText(second);
    const secondQuestion = "支付请求的等待时间如何核对？";
    await page.getByLabel("描述问题", { exact: true }).fill(secondQuestion);
    await button(page, "补充资料").click();
    const upload = page.getByRole("dialog", { name: "补充资料", exact: true });
    await upload.getByLabel("资料名称").fill("支付计时样例");
    await upload
      .getByLabel("资料内容")
      .fill("request=payment-fixture queue_ms=35 execute_ms=4");
    await upload.getByRole("button", { name: "添加到调查" }).click();
    await button(page, "开始调查").click();
    await expect(
      page.getByRole("button", { name: /查看引用：/ }).first(),
    ).toBeVisible({ timeout: 45000 });
    await page.getByText("查看调查过程", { exact: false }).first().click();
    await expect(page.getByText(/本轮返回 1 条全局方法/)).toBeVisible();
    const nav = page.getByRole("navigation", { name: "调查历史" });
    const expandFirst = nav.getByRole("button", {
      name: `展开 ${first}`,
      exact: true,
    });
    if (await expandFirst.isVisible()) await expandFirst.click();
    await expect(
      nav.getByRole("button", { name: runQuestion, exact: true }),
    ).toBeVisible();
    await expect(
      nav.getByRole("button", { name: secondQuestion, exact: true }),
    ).toBeVisible();
    await expect(page.locator(".current-project")).toHaveText(second);
    await capture(page, "project-groups", [
      [
        nav.getByRole("button", { name: first, exact: true }),
        "每个项目有自己的调查记录。",
      ],
      [
        nav.getByRole("button", { name: `在 ${second} 新建调查` }),
        "从项目行的新建按钮发起该项目的调查。",
      ],
    ]);
    await page.goto(original);
    await expect(page.locator(".current-project")).toHaveText(first);
    await expect(
      page.getByRole("heading", { name: runQuestion, exact: true }),
    ).toBeVisible();
    await projectResources(page, "项目记忆");
    await pm.getByRole("button", { name: "撤回记忆" }).click();
    await pm.getByLabel("撤回原因").fill("合成复核：来源失效");
    await pm.getByRole("button", { name: "确认撤回" }).click();
    await expect(pm.getByText("已撤回", { exact: true })).toBeVisible();
    await pm.getByRole("button", { name: "完成" }).click();
    await globalSettings(page);
    await expect(global.getByText("待复核", { exact: true })).toBeVisible();
    await global.getByRole("button", { name: "完成" }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.locator(".current-project")).toHaveText(first);
    await button(page, "打开调查历史").click();
    await expect(
      page.getByRole("navigation", { name: "调查历史" }),
    ).toContainText(second);
    await expect(page.locator(".sidebar .local-profile")).toHaveCount(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
