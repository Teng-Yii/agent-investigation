import { expect, test, type WebSocketRoute } from "@playwright/test";
import { openTeamDatabase } from "../../scripts/team-database.mjs";
import { startTeamWorkbench } from "../../packages/investigation/src/team/server.js";
import { withNativeDsh } from "../support/native-dsh-web.js";

test.use({ trace: "off" });

test("本机个人工作台与原生 DSH 免登录，直接打开同一调查报告", async ({
  page,
  context,
}) => {
  test.setTimeout(90000);
  const db = await openTeamDatabase({ e2e: true });
  const app = await startTeamWorkbench(db.pool, {
    port: 0,
    root: process.cwd(),
    localPersonal: true,
    modelMode: "demo",
    runner: {
      modelMode: "demo",
      cancel: async () => {},
      run: async () => ({
        facts: [],
        hypotheses: [],
        conflicts: [],
        missing: ["合成验收缺少观测"],
        nextChecks: [],
      }),
    },
  });
  const passwords: string[] = [];
  let connects = 0;
  context.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path === "/api/investigationWorkbench/connectLocal") connects++;
    if (
      path === "/api/team/login" ||
      path === "/api/investigationWorkbench/login"
    )
      passwords.push(path);
  });
  try {
    // Start in DSH with a new browser context and no existing workbench cookies.
    await withNativeDsh(Number(new URL(app.origin).port), async (entryUrl) => {
      let gateway: WebSocketRoute | undefined;
      await context.routeWebSocket("**/api/remote.mux", (route) => {
        gateway = route;
        route.connectToServer();
      });
      await page.goto(entryUrl);
      await page
        .getByRole("dialog", { name: "Preview Notice" })
        .getByRole("button", { name: "Continue" })
        .click();
      await page
        .getByRole("dialog", { name: "Get started" })
        .getByRole("button", { name: "Close" })
        .click();
      await page.getByRole("button", { name: "调查助手", exact: true }).click();
      const question = "合成测试：直接打开工作台报告";
      await page.getByLabel("调查问题").fill(question);
      await expect(page.getByText("退出登录", { exact: true })).toHaveCount(0);
      await page.getByRole("button", { name: "核对调查范围" }).click();
      await page.getByRole("button", { name: "确认开始调查" }).click();
      const open = page.getByRole("link", { name: "打开完整工作台" });
      await expect(open).toBeVisible();
      expect(
        (await context.request.get(app.origin + "/api/team/me")).status(),
      ).toBe(401);
      const [report] = await Promise.all([
        page.waitForEvent("popup"),
        open.click(),
      ]);
      const heading = report.getByRole("heading", {
        name: question,
        exact: true,
      });
      await expect(heading).toBeVisible();
      const me = await (
        await context.request.get(app.origin + "/api/team/me")
      ).json();
      expect(me.localPersonal).toBe(true);
      expect(me.user.username).toBe("personal");
      await report.reload();
      await expect(heading).toBeVisible();
      // Expire the browser session while the form remains open; the rejected write may be retried once.
      await report
        .getByRole("button", { name: "新建调查", exact: true })
        .click();
      const later = "合成测试：旧标签恢复后继续调查";
      await report.getByLabel("描述问题", { exact: true }).fill(later);
      const expired = await context.request.post(
        app.origin + "/api/team/logout",
        {
          headers: { origin: app.origin, "x-csrf-token": me.csrf },
          data: {},
        },
      );
      expect(expired.ok()).toBe(true);
      await report
        .getByRole("button", { name: "开始调查", exact: true })
        .click();
      await expect(
        report.getByRole("heading", { name: later, exact: true }),
      ).toBeVisible();
      expect(
        (await db.pool.query("SELECT 1 FROM investigations")).rowCount,
      ).toBe(2);
      expect((await db.pool.query("SELECT 1 FROM team_users")).rowCount).toBe(
        1,
      );
      expect(
        (await db.pool.query("SELECT 1 FROM team_sessions")).rowCount,
      ).toBe(2);
      const originalLink = await open.getAttribute("href");
      await page.reload();
      await page
        .getByRole("dialog", { name: "Get started" })
        .getByRole("button", { name: "Close" })
        .click();
      await page.getByRole("button", { name: "调查助手", exact: true }).click();
      await expect(open).toHaveAttribute("href", originalLink!);
      const before = connects;
      expect(gateway).toBeDefined();
      await gateway!.close({
        code: 1012,
        reason: "synthetic gateway reconnect",
      });
      await expect
        .poll(() => connects, { timeout: 15000 })
        .toBeGreaterThan(before);
      await expect(open).toHaveAttribute("href", originalLink!);
      expect(passwords).toEqual([]);
    });
  } finally {
    await app.close();
    await db.close();
  }
});
