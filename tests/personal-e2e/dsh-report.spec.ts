import { randomUUID } from "node:crypto";
import { test, expect, type Page } from "@playwright/test";

test.use({ trace: "off" });

async function signIn(page: Page, username: string, password: string) {
  await page.getByLabel("账号", { exact: true }).fill(username);
  await page.getByLabel("密码", { exact: true }).fill(password);
  await page.getByRole("button", { name: "登录", exact: true }).click();
}

test("DSH 报告链接在登录后打开其他工作区的指定调查，并拦截错误或越权链接", async ({
  page,
  request,
  baseURL,
}) => {
  const origin = new URL(baseURL!).origin;
  const admin = { username: "testadmin", password: "Synthetic-team-test-42" };
  const login = await request.post("/api/team/login", {
    headers: { origin },
    data: admin,
  });
  expect(login.ok()).toBe(true);
  const me = await (await request.get("/api/team/me")).json();
  expect(me.modelMode).toBe("demo");
  const post = async (path: string, data: unknown) => {
    const res = await request.post("/api/team/" + path, {
      headers: { origin, "x-csrf-token": me.csrf },
      data,
    });
    expect(res.ok(), `${path} returned HTTP ${res.status()}`).toBe(true);
    return res.json();
  };
  const workspace = await post("personal/workspace", {});
  const project = await post("projects", { name: "合成报告链接工作区" });
  const draft = await post("personal/drafts", {
    projectId: project.id,
    requestKey: randomUUID(),
    question: "链接测试记录",
    environment: "local",
    version: "v1",
    timeStart: "2026-11-17T01:00:00Z",
  });
  const logLine = "合成证据行：请求 link-42 已按预期进入队列";
  const material = await post(`incidents/${draft.id}/materials`, {
    name: "link-check.log",
    kind: "log",
    content: logLine + "\n合成验收用",
    source: "合成浏览器验收",
    timeEnd: new Date().toISOString(),
  });
  const createRun = (question: string, materialIds: string[] = []) =>
    post("personal/investigations", {
      incidentId: draft.id,
      requestKey: randomUUID(),
      question,
      materialIds,
      sourceIds: [],
      basis: [],
      period: workspace.demoPeriod,
      budgetUnits: "1000000",
      memoryEnabled: false,
      cooperationEnabled: false,
    });
  const firstTitle = "合成报告链接的早期调查";
  const recentTitle = "合成报告链接的后续调查";
  const first = await createRun(firstTitle, [material.id]);
  const recent = await createRun(recentTitle);
  const outsider = {
    username: `dsh_${randomUUID().slice(0, 8)}`,
    password: "Synthetic-report-test-42",
  };
  await post("users", { ...outsider, displayName: "合成报告链接项目外用户" });
  const link = (projectId: string, runId: string) =>
    "/#investigation/" + [projectId, draft.id, runId].join("/");
  const original = link(project.id, first.id);

  const cited = original + "?scope=1&fact=0&ref=0";
  await page.goto(cited);
  await signIn(page, admin.username, admin.password);
  const title = page.getByRole("heading", { name: firstTitle, exact: true });
  await expect(title).toBeVisible();
  await expect(page.locator(".topbar .current-project")).toHaveText(
    "合成报告链接工作区",
  );
  await expect(page.getByLabel("查看这条记录的其他调查")).toHaveValue(first.id);
  const panel = page.getByRole("complementary", { name: "证据详情" });
  await expect(panel.locator(".code-line.highlight code")).toHaveText(logLine, {
    timeout: 45000,
  });
  await panel.getByRole("button", { name: "关闭证据" }).click();
  await expect(page).toHaveURL(origin + original);
  await expect(panel).toBeHidden();
  await page.goBack();
  await expect(panel.locator(".code-line.highlight code")).toHaveText(logLine);
  await page.goto(original + "?scope=2&fact=0&ref=0");
  await expect(page.getByRole("alert")).toContainText("引用已不可用");
  await expect(panel).toBeHidden();
  await page.goto(original);
  await page.getByLabel("查看这条记录的其他调查").selectOption(recent.id);
  await expect(page).toHaveURL(origin + link(project.id, recent.id));
  await expect(page.getByRole("heading", { name: recentTitle })).toBeVisible();
  await page.goBack();
  await expect(title).toBeVisible();
  await page
    .getByRole("button", {
      name: "在 合成报告链接工作区 新建调查",
      exact: true,
    })
    .click();
  await expect(page).toHaveURL(origin + "/");
  await expect(
    page.getByRole("heading", { name: "你想查清什么？" }),
  ).toBeVisible();
  await page.goBack();
  await expect(title).toBeVisible();
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "调查历史" })
    .getByRole("button", { name: recentTitle })
    .click();
  await expect(page).toHaveURL(origin + link(project.id, recent.id));
  await page.goBack();
  await expect(
    page.getByRole("heading", { name: "你想查清什么？" }),
  ).toBeVisible();
  await page.goForward();
  await expect(page.getByRole("heading", { name: recentTitle })).toBeVisible();
  // Enter another project's report from an expanded group, then return to
  // the original bare homepage even though the most recent explicit choice changed.
  await page.goto("/");
  await page
    .getByRole("navigation", { name: "调查历史" })
    .getByRole("button", { name: "个人项目", exact: true })
    .click();
  await expect(page.locator(".current-project")).toHaveText("个人项目");
  await page
    .getByRole("navigation", { name: "调查历史" })
    .getByRole("button", { name: recentTitle, exact: true })
    .click();
  await expect(page).toHaveURL(origin + link(project.id, recent.id));
  await page.goBack();
  await expect(page.locator(".current-project")).toHaveText("个人项目");
  await expect(
    page.getByRole("heading", { name: "你想查清什么？" }),
  ).toBeVisible();
  for (const invalid of [
    link(workspace.projectId, first.id),
    link(project.id, randomUUID()),
    "/#investigation/bad",
  ]) {
    await page.goto(invalid);
    await expect(page.getByRole("alert")).toHaveText(/不匹配|格式不正确/);
    await expect(page.locator(".user-question")).toHaveCount(0);
  }
  await page.context().clearCookies();
  await page.reload();
  await page.goto(original);
  await signIn(page, outsider.username, outsider.password);
  await expect(page.getByRole("alert")).toHaveText(/无权访问/);
  await expect(page.getByText(firstTitle, { exact: true })).toHaveCount(0);
  await expect(page.getByText(recentTitle, { exact: true })).toHaveCount(0);
});
