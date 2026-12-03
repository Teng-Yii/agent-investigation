import { expect, test } from "@playwright/test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { withNativeDsh } from "../support/native-dsh-web.js";

test.use({ trace: "off" });

test("从原生 DSH 发起并继续同一条工作台调查", async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(120000);
  const question = "合成入口验收：请调查任务队列的状态";
  const followup = "请在同一范围复核队列状态的证据";
  const credentials = {
    username: "testadmin",
    password: "Synthetic-team-test-42",
  };
  const platform = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("Synthetic queue observation: 9 requests waiting.\n");
  });
  await new Promise<void>((done) => platform.listen(0, "127.0.0.1", done));
  const sourceURL = `http://127.0.0.1:${(platform.address() as AddressInfo).port}/status`;
  try {
    const origin = new URL(baseURL!).origin;
    const login = await context.request.post(origin + "/api/team/login", {
      headers: { origin },
      data: credentials,
    });
    expect(login.ok()).toBe(true);
    const identity = await (
      await context.request.get(origin + "/api/team/me")
    ).json();
    const headers = { origin, "x-csrf-token": identity.csrf };
    const ws = await context.request.post(
      origin + "/api/team/personal/workspace",
      { headers, data: {} },
    );
    const { projectId } = await ws.json();
    const source = await context.request.post(
      origin + `/api/team/projects/${projectId}/sources`,
      {
        headers,
        data: {
          name: "原生入口合成平台",
          environment: "local",
          enabled: true,
          config: { kind: "web", url: sourceURL },
        },
      },
    );
    expect(source.ok()).toBe(true);
    const contextBasis = await context.request.post(
      origin + "/api/team/personal/basis",
      {
        headers,
        data: {
          projectId,
          environment: "local",
          kind: "context",
          name: "原生入口合成背景",
          content: "合成检查说明",
          enabled: true,
        },
      },
    );
    expect(contextBasis.ok()).toBe(true);
    await withNativeDsh(Number(new URL(origin).port), async (entryUrl) => {
      await page.goto(entryUrl);
      await page
        .getByRole("dialog", { name: "Preview Notice" })
        .getByRole("button", { name: "Continue" })
        .click();
      const entry = page.getByRole("button", { name: "调查助手", exact: true });
      const signIntoDock = async () => {
        await page
          .getByRole("dialog", { name: "Get started" })
          .getByRole("button", { name: "Close" })
          .click();
        await entry.click({ timeout: 25000 });
        await page
          .getByLabel("用户名", { exact: true })
          .fill(credentials.username);
        await page
          .getByLabel("密码", { exact: true })
          .fill(credentials.password);
        await page.getByRole("button", { name: "登录工作台" }).click();
      };
      await signIntoDock();
      await page
        .getByRole("combobox", { name: "项目", exact: true })
        .selectOption(projectId);
      await page.getByLabel("调查问题").fill(question);
      const selectedSource = page.getByRole("checkbox", {
        name: /原生入口合成平台/,
      });
      const selectedContext = page.getByRole("checkbox", {
        name: /原生入口合成背景/,
      });
      const selectInputs = async () => {
        await selectedSource.check();
        await selectedContext.check();
      };
      const expectCleared = async () => {
        await expect(selectedSource).not.toBeChecked();
        await expect(selectedContext).not.toBeChecked();
      };
      await selectInputs();
      await page.getByLabel("版本", { exact: true }).fill("native-smoke");
      await expectCleared();
      await selectInputs();
      await page
        .getByLabel("起始时间", { exact: true })
        .fill("2026-01-01T09:00");
      await expectCleared();
      await selectInputs();
      const environment = page.getByRole("combobox", {
        name: "环境",
        exact: true,
      });
      await environment.selectOption("");
      await page.getByLabel("环境名称").fill("native-other");
      await expect(selectedContext).toHaveCount(0);
      await environment.selectOption("local");
      await expectCleared();
      await selectedSource.check();
      await page.getByRole("button", { name: "核对调查范围" }).click();
      // Lose only the reply after the business server accepted the synthetic run.
      // The new page must recover it without a second start request.
      let committedRun = "";
      let startCount = 0;
      await page.route(
        "**/api/investigationWorkbench/request",
        async (route) => {
          if (
            route.request().postDataJSON()?.payload?.args?.input?.path !==
            "personal/investigations"
          )
            return route.continue();
          startCount++;
          const reply = await route.fetch();
          committedRun = (await reply.json()).result.value.id;
          await route.abort();
        },
      );
      await page.getByRole("button", { name: "确认开始调查" }).click();
      await expect.poll(() => committedRun).toMatch(/^[0-9a-f-]{36}$/);
      await page.reload();
      await signIntoDock();
      const reportLink = page.getByRole("link", { name: "打开完整工作台" });
      await expect(reportLink).toHaveAttribute(
        "href",
        new RegExp(`^http://127.0.0.1:\\d+/#investigation/${projectId}/`),
      );
      const href = (await reportLink.getAttribute("href"))!;
      const [, , incident, run] = new URL(href).hash.split("/");
      expect(run).toBe(committedRun);
      expect(startCount).toBe(1);
      const detail = async () =>
        await (
          await context.request.get(
            origin + `/api/team/incidents/${incident}/investigations/${run}`,
          )
        ).json();
      const stage = async () => {
        const r = await detail();
        return [r.scope?.revision, r.status];
      };
      await expect
        .poll(stage, { timeout: 45000 })
        .toEqual([1, expect.stringMatching(/^(partial|completed)$/)]);
      const first = await detail();
      const citation = first.report.facts.flatMap(
        (fact: { evidence: unknown[] }) => fact.evidence,
      )[0];
      expect(citation).toBeTruthy();
      const citationLink = page.locator('a[href*="?scope=1&fact="]').first();
      await expect(citationLink).toBeVisible();
      const [report] = await Promise.all([
        page.waitForEvent("popup"),
        citationLink.click(),
      ]);
      await expect(
        report.getByRole("heading", { name: question, exact: true }),
      ).toBeVisible();
      await expect(
        report.getByRole("complementary", { name: "证据详情" }),
      ).toContainText("9 requests waiting");
      await page.getByLabel("继续追问").fill(followup);
      await page.getByRole("button", { name: "核对追问" }).click();
      await page.getByRole("button", { name: "确认继续调查" }).click();
      await expect
        .poll(stage, { timeout: 45000 })
        .toEqual([2, expect.stringMatching(/^(partial|completed)$/)]);
      expect(
        (await detail()).notes.some(
          (note: { text: string }) => note.text === followup,
        ),
      ).toBe(true);
      await expect(reportLink).toHaveAttribute("href", href);
      await expect(
        page.getByRole("status").filter({ hasText: "范围 r2" }),
      ).toBeVisible();
      await expect(
        page.locator('a[href*="?scope=2&fact="]').first(),
      ).toBeVisible();
      await page.screenshot({
        path: test.info().outputPath("native-investigation.png"),
      });

      const secondQuestion = "合成验收：这条调查从独立工作台开始";
      await report.goto(origin);
      await report
        .getByRole("button", { name: "进入 个人项目", exact: true })
        .click();
      await report.getByLabel("描述问题", { exact: true }).fill(secondQuestion);
      await report
        .getByRole("button", { name: "开始调查", exact: true })
        .click();
      await expect(
        report.getByRole("heading", { name: secondQuestion, exact: true }),
      ).toBeVisible();
      const secondLink = report.url();
      expect(secondLink).toContain("/#investigation/" + projectId + "/");
      expect(secondLink).not.toBe(href);
      await page
        .getByRole("button", { name: "接续已有调查", exact: true })
        .click();
      await page.getByLabel("调查报告链接").fill(secondLink);
      await page
        .getByRole("button", { name: "打开这条调查", exact: true })
        .click();
      await expect(reportLink).toHaveAttribute("href", secondLink);
      await expect(
        page.getByText(secondQuestion, { exact: true }),
      ).toBeVisible();
      await page.getByLabel("继续追问").fill("请在工作台创建的这条记录上复核");
      await page.getByRole("button", { name: "核对追问" }).click();
      await page.getByRole("button", { name: "确认继续调查" }).click();
      await expect(
        page.getByRole("status").filter({ hasText: "范围 r2" }),
      ).toBeVisible({ timeout: 45000 });
      await expect(reportLink).toHaveAttribute("href", secondLink);
    });
  } finally {
    await new Promise<void>((done) => platform.close(() => done()));
  }
});
