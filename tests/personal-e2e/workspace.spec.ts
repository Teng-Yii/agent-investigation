import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { expect, test, type Page } from "@playwright/test";
import { sourceMcpFixture } from "../support/source-mcp-fixture.mjs";

async function signIn(
  page: Page,
  username = "testadmin",
  password = "Synthetic-team-test-42",
) {
  await page.goto("/");
  await page.getByLabel("账号", { exact: true }).fill(username);
  await page.getByLabel("密码", { exact: true }).fill(password);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await page
    .getByRole("button", { name: "进入 个人项目", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "你想查清什么？" }),
  ).toBeVisible();
}

async function addEvidence(
  page: Page,
  name: string,
  content: string,
  kind = "log",
) {
  await page.getByRole("button", { name: "补充资料", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "补充资料" });
  await dialog.getByLabel("资料名称").fill(name);
  await dialog.getByLabel("资料类型").selectOption(kind);
  await dialog.getByLabel("资料内容").fill(content);
  await dialog.getByRole("button", { name: "添加到调查" }).click();
  await expect(dialog).toBeHidden();
}

async function post(page: Page, path: string, data: unknown) {
  return page.evaluate(
    async ({ path, data }) => {
      const identity = await (await fetch("/api/team/me")).json();
      const response = await fetch("/api/team/" + path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-csrf-token": identity.csrf,
        },
        body: JSON.stringify(data),
      });
      const body = await response.json();
      if (!response.ok) throw Error(body.error);
      return { actor: identity.user.id, body };
    },
    { path, data },
  );
}

test("个人调查用实际材料与协作任务续查并保留报告和人工确认的经验", async ({
  page,
}) => {
  const question = "合成验收：请协作核对订单接口超时的代码和日志线索";
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.setViewportSize({ width: 1440, height: 960 });
  await signIn(page);
  await test.info().attach("个人调查桌面空态", {
    body: await page.screenshot(),
    contentType: "image/png",
  });
  await expect(page.getByText("模拟模式", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "调查实验室" })).toHaveCount(0);
  await page.getByRole("button", { name: "开始调查", exact: true }).click();
  await expect(page.getByText("先描述你想查清的问题。")).toBeVisible();

  await page.getByRole("button", { name: "项目资料", exact: true }).click();
  await page
    .getByRole("button", { name: "仓库外的背景与排查约定", exact: true })
    .click();
  const basis = page.getByRole("dialog", { name: "仓库外的背景与排查约定" });
  await basis
    .getByRole("button", { name: "添加背景或约定", exact: true })
    .click();
  await basis.getByLabel("名称").fill("订单只读调查约定");
  await basis
    .getByLabel("内容")
    .fill("合成验收约定：先核对日志与代码版本，不据此下根因判断。");
  await basis.getByRole("button", { name: "保存" }).click();
  await basis.getByLabel(/本次使用：订单只读调查约定/).check();
  await basis.getByRole("button", { name: "完成", exact: true }).click();

  await page.getByLabel("描述问题", { exact: true }).fill(question);
  await addEvidence(
    page,
    "gateway.log",
    "request_id=r418 total_ms=3018 inventory_rpc_ms=2890\n仅用于合成验收。",
  );
  await addEvidence(
    page,
    "release.diff",
    "inventory.pool.max = 20\n只用于合成协作验收。",
    "code",
  );
  await page.getByRole("button", { name: "开始调查", exact: true }).click();
  await expect(page.getByRole("heading", { name: question })).toBeVisible();
  const process = page.locator(".activity").last();
  await expect(process.getByText("查看调查过程", { exact: false })).toBeVisible(
    { timeout: 45000 },
  );
  await process.locator(":scope > summary").click();
  await expect(process.getByText("代码 Agent", { exact: true })).toBeVisible();
  await expect(process.getByText("日志 Agent", { exact: true })).toBeVisible();
  const delegationReceipt = process
    .locator('[aria-label="依据来源"] details')
    .filter({ hasText: "investigation_delegate" });
  await delegationReceipt.locator("summary").click();
  await expect(
    delegationReceipt.getByText(/investigation_delegate · 收到返回/),
  ).toBeVisible();

  const citation = page.getByRole("button", { name: /查看引用：/ }).first();
  await citation.click();
  const excerpt = page.getByRole("complementary", { name: "证据详情" });
  await expect(
    excerpt.getByRole("heading", { name: "证据原文" }),
  ).toBeVisible();
  await expect(excerpt.locator(".code-line.highlight").first()).toBeVisible();
  await test.info().attach("个人调查桌面引用", {
    body: await page.screenshot(),
    contentType: "image/png",
  });
  await excerpt.getByRole("button", { name: "关闭证据" }).click();

  await addEvidence(
    page,
    "runtime.log",
    "新增计时记录：连接等待100毫秒。\n仅用于合成续查验收。",
  );
  await page
    .getByLabel("继续追问", { exact: true })
    .fill("请核对新增计时记录，保留无法确定的根因。");
  await page.getByRole("button", { name: "继续调查", exact: true }).click();
  await expect(page.getByText(/历史结果（2/)).toBeVisible({ timeout: 45000 });
  await page.getByRole("button", { name: "存为调查记忆" }).click();
  const memory = page.getByRole("dialog", { name: "存为调查记忆" });
  await memory.getByRole("button", { name: "读取待确认报告" }).click();
  await memory
    .getByLabel("人工核实结果")
    .fill("合成验收：已人工核对新增计时记录，本例不代表真实故障。");
  await memory.getByRole("button", { name: "确认并保存记忆" }).click();
  await expect(memory).toBeHidden();

  await page.reload();
  await page
    .getByRole("navigation", { name: "调查历史" })
    .getByRole("button", { name: question })
    .click();
  await expect(page.getByText(/历史结果（2/)).toBeVisible();
  await page.getByRole("button", { name: "项目资料", exact: true }).click();
  await page.getByRole("button", { name: "项目记忆", exact: true }).click();
  const memories = page.getByRole("dialog", { name: "项目记忆" });
  await expect(memories.locator(".memory-outcome")).toContainText(
    "本例不代表真实故障",
  );
  await memories.getByRole("button", { name: "关闭弹窗" }).click();
  await page
    .getByRole("button", { name: "在 个人项目 新建调查", exact: true })
    .click();
  await page
    .getByLabel("描述问题", { exact: true })
    .fill("合成验收：检索订单接口超时的历史经验");
  await page.getByRole("button", { name: "开始调查", exact: true }).click();
  const second = page.locator(".activity").last();
  await expect(second.getByText(/查看调查过程/)).toBeVisible({
    timeout: 45000,
  });
  await second.locator(":scope > summary").click();
  await expect(second.getByText(/版本 .*当前可用/)).toBeVisible();
  const memoryReceipt = second
    .locator('[aria-label="依据来源"] details')
    .filter({ hasText: "memory_read" });
  await memoryReceipt.locator(":scope > summary").click();
  await expect(
    memoryReceipt.getByText(/memory_recent · 收到返回/),
  ).toBeVisible();
  await expect(memoryReceipt.getByText(/memory_read · 收到返回/)).toBeVisible();
  await page.getByRole("button", { name: "项目资料", exact: true }).click();
  await page.getByRole("button", { name: "项目记忆", exact: true }).click();
  const remembered = page.getByRole("dialog", { name: "项目记忆" });
  await remembered
    .getByRole("button", { name: "撤回记忆", exact: true })
    .click();
  await remembered
    .getByLabel("撤回原因")
    .fill("合成完整流程：验证撤回后历史线索立即失效");
  await remembered
    .getByRole("button", { name: "确认撤回", exact: true })
    .click();
  await expect(remembered.getByText("已撤回", { exact: true })).toBeVisible();
  await remembered.getByRole("button", { name: "完成", exact: true }).click();
  await expect(
    page.getByText("已引用的历史经验已撤回或变更，请重新核实", { exact: true }),
  ).toBeVisible();
  await page.getByText(/历史结果（1/).click();
  await page.getByText(/范围修订 1 ·/).click();
  await expect(
    page.getByText("历史来源已撤回或校验失效。", { exact: true }),
  ).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test("窄屏从项目分组访问旧记录，历史抽屉和证据侧栏可用", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  const project = await post(page, "projects", { name: "合成旧项目" });
  const incident = await post(page, `projects/${project.body.id}/incidents`, {
    title: "合成旧记录",
    impact: "只验证历史兼容",
    service: "orders",
    environment: "test",
    version: "v42",
    occurredAt: "2026-11-17T01:00:00Z",
    ownerId: project.actor,
    severity: "P2",
  });
  await post(page, `incidents/${incident.body.id}/materials`, {
    name: "old-record.log",
    kind: "log",
    content: "旧记录仍可以读取。\n合成材料。",
    source: "合成",
    timeEnd: "2026-11-17T02:00:00Z",
  });
  await page.reload();
  const draftText = "正在编写的其他项目问题";
  await page.getByLabel("描述问题", { exact: true }).fill(draftText);
  const menu = page.getByRole("button", { name: "打开调查历史", exact: true });
  await menu.click();
  await page
    .getByRole("button", { name: "展开 合成旧项目", exact: true })
    .click();
  const record = page
    .getByRole("navigation", { name: "调查历史" })
    .getByRole("button", { name: "合成旧记录", exact: true });
  page.once("dialog", async (dialog) => {
    expect(dialog.type()).toBe("confirm");
    await dialog.dismiss();
  });
  await record.click();
  await page.keyboard.press("Escape");
  await expect(page.getByLabel("描述问题", { exact: true })).toHaveValue(
    draftText,
  );
  await expect(page.locator(".current-project")).toHaveText("个人项目");
  await menu.click();
  page.once("dialog", async (dialog) => {
    expect(dialog.type()).toBe("confirm");
    await dialog.accept();
  });
  await record.click();
  await expect(page.locator(".current-project")).toHaveText("合成旧项目");
  await expect(page.getByRole("heading", { name: "合成旧记录" })).toBeVisible();
  await page
    .getByRole("button", { name: "old-record.log", exact: true })
    .click();
  const evidence = page.getByRole("complementary", { name: "证据详情" });
  await expect(evidence.getByText("旧记录仍可以读取。")).toBeVisible();
  const boxes = await page.locator(".main").evaluate((main) => ({
    document: document.documentElement.scrollWidth,
    viewport: innerWidth,
    main: main.getBoundingClientRect().right,
    panel: main.querySelector(".evidence-panel")?.getBoundingClientRect().right,
  }));
  expect(boxes.document).toBeLessThanOrEqual(boxes.viewport);
  expect(boxes.panel).toBeLessThanOrEqual(boxes.main);
  await test.info().attach("个人调查窄屏证据", {
    body: await page.screenshot(),
    contentType: "image/png",
  });
  await page.keyboard.press("Escape");
  await expect(evidence).toBeHidden();
});

test("只读成员可查看授权历史但不能写入，项目外账号不可读取", async ({
  page,
  browser,
}) => {
  await signIn(page);
  const project = await post(page, "projects", { name: "合成只读范围" });
  const viewer = await post(page, "users", {
    username: "synthetic_viewer",
    displayName: "合成只读用户",
    password: "Synthetic-viewer-test-42",
  });
  await post(page, `projects/${project.body.id}/members`, {
    userId: viewer.body.id,
    role: "viewer",
  });
  await post(page, "users", {
    username: "synthetic_outsider",
    displayName: "合成项目外用户",
    password: "Synthetic-outsider-test-42",
  });
  const incident = await post(page, `projects/${project.body.id}/incidents`, {
    title: "合成授权历史",
    impact: "验证只读权限",
    service: "orders",
    environment: "test",
    version: "v42",
    occurredAt: "2026-11-17T01:00:00Z",
    ownerId: project.actor,
    severity: "P2",
  });
  const readerContext = await browser.newContext();
  const outsiderContext = await browser.newContext();
  const login = async (client: Page, username: string, password: string) => {
    await client.goto("http://127.0.0.1:4331/");
    await client.getByLabel("账号", { exact: true }).fill(username);
    await client.getByLabel("密码", { exact: true }).fill(password);
    await client.getByRole("button", { name: "登录", exact: true }).click();
    await expect(
      client.getByRole("heading", { name: "选择项目", exact: true }),
    ).toBeVisible();
    if (username === "synthetic_viewer")
      await client
        .getByRole("button", { name: "进入 合成只读范围", exact: true })
        .click();
  };
  try {
    const reader = await readerContext.newPage();
    const privateWorkspace = await post(page, "personal/workspace", {});
    const privateTitle = "当前用例的管理员私有记录";
    const privateImpact = "当前用例的私有合成说明";
    await post(page, `projects/${privateWorkspace.body.projectId}/incidents`, {
      title: privateTitle,
      impact: privateImpact,
      service: "fixture",
      environment: "local",
      version: "v1",
      occurredAt: "2026-11-17T01:00:00Z",
      ownerId: project.actor,
      severity: "P3",
    });
    await page.reload();
    await page
      .getByRole("navigation", { name: "调查历史" })
      .getByRole("button", { name: privateTitle, exact: true })
      .click();
    await expect(
      page.getByRole("heading", { name: privateTitle, exact: true }),
    ).toBeVisible();
    await expect(page.getByText(privateImpact, { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page
      .getByRole("dialog", { name: "设置" })
      .getByRole("button", { name: "退出登录", exact: true })
      .click();
    await login(page, "synthetic_viewer", "Synthetic-viewer-test-42");
    await expect(page.getByText(privateTitle, { exact: true })).toHaveCount(0);
    await expect(page.getByText(privateImpact, { exact: true })).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "合成授权历史", exact: true }),
    ).toBeVisible();
    await login(reader, "synthetic_viewer", "Synthetic-viewer-test-42");
    await expect(
      reader.getByText("你对此项目只有查看权限", { exact: false }),
    ).toBeVisible();
    await expect(
      reader.getByRole("button", { name: "开始调查", exact: true }),
    ).toHaveCount(0);
    await reader.getByRole("button", { name: "合成授权历史" }).click();
    await expect(
      reader.getByRole("heading", { name: "合成授权历史" }),
    ).toBeVisible();
    const writeStatus = await reader.evaluate(
      async ({ projectId }) => {
        const identity = await (await fetch("/api/team/me")).json();
        return (
          await fetch("/api/team/personal/drafts", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-csrf-token": identity.csrf,
            },
            body: JSON.stringify({
              projectId,
              requestKey: crypto.randomUUID(),
              question: "合成权限验证",
              environment: "test",
              version: "v42",
              timeStart: "2026-11-17T01:00:00Z",
            }),
          })
        ).status;
      },
      { projectId: project.body.id },
    );
    expect(writeStatus).toBe(403);
    const outside = await outsiderContext.newPage();
    await login(outside, "synthetic_outsider", "Synthetic-outsider-test-42");
    await expect(outside.getByText(/暂无可访问的项目/)).toBeVisible();
    const readStatus = await outside.evaluate(
      async ({ projectId, incidentId }) =>
        (
          await Promise.all([
            fetch(`/api/team/personal/history?projectId=${projectId}`),
            fetch(`/api/team/incidents/${incidentId}`),
          ])
        ).map((response) => response.status),
      { projectId: project.body.id, incidentId: incident.body.id },
    );
    expect(readStatus).toEqual([403, 403]);
  } finally {
    await Promise.all([readerContext.close(), outsiderContext.close()]);
  }
});

test("刷新后从同一草稿恢复，并选择实际检查过的 MCP 来源", async ({ page }) => {
  const remote = await sourceMcpFixture();
  try {
    await signIn(page);
    const projectId = await page.evaluate(async () => {
      const projects = await (await fetch("/api/team/projects")).json();
      return projects.find(
        (project: { name: string }) => project.name === "个人工作区",
      )?.id as string;
    });
    const question = "合成验收：恢复中断的调查草稿";
    const {
      body: { id: incidentId },
    } = await post(page, "personal/drafts", {
      projectId,
      requestKey: crypto.randomUUID(),
      question,
      environment: "local",
      version: "fixture-v1",
      timeStart: "2026-11-17T01:00:00Z",
    });
    await post(page, `incidents/${incidentId}/materials`, {
      name: "restored.log",
      content: "synthetic response-time=450",
      kind: "log",
      source: "合成草稿",
      timeEnd: "2026-11-17T01:01:00Z",
    });
    await page.reload();
    await page
      .getByRole("navigation", { name: "调查历史" })
      .getByRole("button", { name: /恢复中断的调查草稿/ })
      .click();
    await expect(
      page.getByText("草稿 · 未开始", { exact: true }),
    ).toBeVisible();
    await expect(page.getByLabel("描述问题")).toHaveValue(question);
    await expect(page.getByLabel("本次使用：restored.log")).toBeChecked();

    await page
      .getByRole("button", { name: "选择调查对象", exact: true })
      .click();
    await page.getByRole("button", { name: "新增对象", exact: true }).click();
    const add = page.getByRole("dialog", { name: "新增调查对象" });
    await add.getByLabel("对象名称（选填）").fill("合成 MCP");
    await add.getByLabel("对象类型").selectOption("mcp");
    await add.getByLabel("MCP 服务地址").fill(remote.url);
    await add.getByLabel(/允许的只读工具/).fill("read_events");
    await add.getByRole("button", { name: "保存对象", exact: true }).click();
    const connections = page.getByRole("dialog", { name: "调查对象" });
    await connections
      .getByRole("button", { name: "检查连接：合成 MCP" })
      .click();
    await expect(connections.getByText(/连接检查通过/)).toBeVisible();
    await expect(connections.getByText(/delete_events/)).toHaveCount(0);
    const sourceId = await page.evaluate(async (project) => {
      const sources = await (
        await fetch(`/api/team/projects/${project}/sources`)
      ).json();
      return sources.find((s: { name: string }) => s.name === "合成 MCP")
        .id as string;
    }, projectId);
    // The scripted demo has no MCP arguments for this fixture. Use the
    // authenticated collection API to verify the MCP snapshot in the page.
    remote.failNext();
    const failed = await page.evaluate(
      async ({ incidentId, sourceId }) => {
        const me = await (await fetch("/api/team/me")).json();
        const r = await fetch(`/api/team/incidents/${incidentId}/collections`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": me.csrf,
          },
          body: JSON.stringify({
            sourceId,
            requestKey: crypto.randomUUID(),
            request: {
              kind: "mcp",
              tool: "read_events",
              arguments: { query: "flow-1" },
            },
          }),
        });
        return r.status;
      },
      { incidentId, sourceId },
    );
    expect(failed).toBeGreaterThanOrEqual(400);
    const collected = await post(page, `incidents/${incidentId}/collections`, {
      sourceId,
      requestKey: crypto.randomUUID(),
      request: {
        kind: "mcp",
        tool: "read_events",
        arguments: { query: "flow-1" },
      },
    });
    expect(collected.body.materialId).toMatch(/^[a-f0-9-]{36}$/);
    const receipts = await page.evaluate(
      async (id) =>
        await (await fetch(`/api/team/incidents/${id}/collections`)).json(),
      incidentId,
    );
    expect(
      receipts.find((r: { id: string }) => r.id === collected.body.collectionId)
        .status,
    ).toBe("completed");
    expect(
      receipts.some((r: { status: string }) => r.status === "failed"),
    ).toBe(true);
    expect(remote.calls).toHaveLength(2);
    expect(remote.calls[1].arguments.query).toBe("flow-1");
    await connections.getByLabel("允许本次调查读取：合成 MCP").check();
    await connections
      .getByRole("button", { name: "完成", exact: true })
      .click();
    page.once("dialog", async (dialog) => {
      expect(dialog.type()).toBe("beforeunload");
      await dialog.accept();
    });
    await page.reload();
    await page
      .getByRole("navigation", { name: "调查历史" })
      .getByRole("button", { name: /恢复中断的调查草稿/ })
      .click();
    await expect(page.getByLabel(/本次使用：collection-/)).toBeChecked();
    await page
      .getByRole("button", { name: "选择调查对象", exact: true })
      .click();
    await page
      .getByRole("dialog", { name: "调查对象" })
      .getByLabel("允许本次调查读取：合成 MCP")
      .check();
    await page
      .getByRole("dialog", { name: "调查对象" })
      .getByRole("button", { name: "完成", exact: true })
      .click();
    await page.getByRole("button", { name: "开始调查", exact: true }).click();
    await expect(page.getByText("查看调查过程", { exact: true })).toBeVisible({
      timeout: 45000,
    });
    const persisted = await page.evaluate(
      async (id) =>
        (await (await fetch(`/api/team/incidents/${id}`)).json())
          .investigations,
      incidentId,
    );
    expect(persisted).toHaveLength(1);
    expect(persisted[0].question).toBe(question);
    const item = await page.evaluate(
      async (id) => await (await fetch(`/api/team/incidents/${id}`)).json(),
      incidentId,
    );
    const snapshot = item.materials.find((m: { name: string }) =>
      m.name.startsWith("collection-"),
    );
    expect(snapshot).toBeTruthy();
    await page
      .getByRole("button", { name: snapshot.name, exact: true })
      .click();
    const evidence = page.getByRole("complementary", { name: "证据详情" });
    await expect(evidence.getByText(/request=flow-1 status=504/)).toBeVisible();
    await expect(evidence).not.toContainText("fixture-hidden");
    await expect(evidence.getByText(/truncated/)).toBeVisible();
  } finally {
    await remote.close();
  }
});

test("停止调查保留记录，已取消调查不能被继续按钮重启", async ({ page }) => {
  await signIn(page);
  // Cancellation can legitimately leave unknown usage in this actor's parent
  // budget. Give this destructive lifecycle fixture its own synthetic account.
  const username = "synthetic_cancel_owner";
  const password = "Synthetic-cancel-test-42";
  const account = await post(page, "users", {
    username,
    password,
    displayName: "合成取消用例",
  });
  const fixturePool = new Pool({
    connectionString: "postgres://postgres@127.0.0.1:55439/investigation_e2e",
  });
  try {
    await fixturePool.query(
      "UPDATE team_users SET is_admin=true WHERE id=$1 AND username=$2",
      [account.body.id, username],
    );
  } finally {
    await fixturePool.end();
  }
  await page.getByRole("button", { name: "设置", exact: true }).click();
  await page
    .getByRole("dialog", { name: "设置" })
    .getByRole("button", { name: "退出登录", exact: true })
    .click();
  await signIn(page, username, password);
  const question = "合成完整流程：取消正在执行的协作调查";
  await page.getByLabel("描述问题", { exact: true }).fill(question);
  await addEvidence(page, "cancel.log", "合成日志：请求仍待核查。");
  await addEvidence(
    page,
    "cancel.ts",
    "// 合成代码\nconst timeout = 3000;",
    "code",
  );
  await page.getByRole("button", { name: "开始调查", exact: true }).click();
  await page.getByRole("button", { name: "停止调查", exact: true }).click();
  await expect(
    page.getByText("已停止本次调查。问题、已保存的材料和既有报告仍可查看。", {
      exact: true,
    }),
  ).toBeVisible({ timeout: 30000 });
  await expect(
    page.getByRole("button", { name: "继续调查", exact: true }),
  ).toHaveCount(0);
  await page.reload();
  await page
    .getByRole("navigation", { name: "调查历史" })
    .getByRole("button", { name: question, exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: question, exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("已停止本次调查。问题、已保存的材料和既有报告仍可查看。", {
      exact: true,
    }),
  ).toBeVisible();
});

test("只添加仓库和平台入口即可开始调查并查看 Agent 读取的原文", async ({
  page,
}) => {
  const root = await mkdtemp(join(tmpdir(), "investigation-targets-"));
  const repository = join(root, "orders");
  const requests: string[] = [];
  const platform = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`);
    response.setHeader("Content-Type", "text/plain; charset=utf-8");
    response.end("Synthetic platform observation: order queue is paused.");
  });
  try {
    await mkdir(repository);
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
        cwd: repository,
        stdio: "ignore",
      });
    git("init", "--template=");
    const code = join(repository, "orders.ts");
    await writeFile(code, "export const orderTimeoutMs = 3000;\n");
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
    await writeFile(code, "export const orderTimeoutMs = 4500;\n");
    await new Promise<void>((resolve) =>
      platform.listen(0, "127.0.0.1", resolve),
    );
    const address = platform.address();
    if (!address || typeof address === "string")
      throw Error("Fixture port unavailable");

    await page.setViewportSize({ width: 1440, height: 960 });
    await signIn(page);
    const question = "合成验收：订单接口超时，请检查代码与平台状态";
    const uploads: string[] = [];
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        new URL(request.url()).pathname.endsWith("/materials")
      )
        uploads.push(request.url());
    });
    await expect(
      page.locator(".composer-actions .action-group button"),
    ).toHaveText(["补充资料"]);
    await expect(
      page.locator(".draft-inputs").getByText("本次读取", { exact: true }),
    ).toBeVisible();
    await expect(
      page
        .locator(".draft-inputs")
        .getByRole("button", { name: "选择调查对象", exact: true }),
    ).toBeVisible();
    await page.getByLabel("描述问题", { exact: true }).fill(question);
    await page
      .getByRole("button", { name: "选择调查对象", exact: true })
      .click();
    const targets = page.getByRole("dialog", { name: "调查对象", exact: true });
    await targets
      .getByRole("button", { name: "新增对象", exact: true })
      .click();
    const form = page.getByRole("dialog", {
      name: "新增调查对象",
      exact: true,
    });
    await expect(form.getByLabel("对象类型")).toHaveValue("repository");
    await expect(form.getByLabel("分支、标签或提交（选填）")).toBeHidden();
    await form.getByLabel("代码仓库位置").fill(repository);
    await form.getByRole("button", { name: "保存对象", exact: true }).click();
    await targets.getByLabel("允许本次调查读取：orders").check();

    await targets
      .getByRole("button", { name: "新增对象", exact: true })
      .click();
    await form.getByLabel("对象类型").selectOption("web");
    await expect(form.getByText(/仅发送静态 GET 请求/)).toBeVisible();
    await form
      .getByLabel("平台或接口地址")
      .fill(`http://127.0.0.1:${address.port}/status`);
    await form.getByLabel("对象名称（选填）").fill("订单状态页");
    await form.getByRole("button", { name: "保存对象", exact: true }).click();
    await targets.getByLabel("允许本次调查读取：订单状态页").check();
    await targets.getByRole("button", { name: "完成", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "orders · r1", exact: true }),
    ).toBeVisible();
    expect(requests).toEqual([]);
    await page.getByRole("button", { name: "开始调查", exact: true }).click();
    await expect(page.getByRole("heading", { name: question })).toBeVisible();
    const process = page.locator(".activity").last();
    await expect(
      process.getByText("查看调查过程", { exact: false }),
    ).toBeVisible({ timeout: 45000 });
    await expect(process.locator(".activity-summary-status")).toHaveText(
      /^(已完成|已有部分结果)/,
    );
    await expect(
      page.getByRole("button", { name: /查看引用：/ }).first(),
    ).toBeVisible();
    await process.locator(":scope > summary").click();
    for (const tool of [
      "source_list",
      "source_inspect",
      "source_collect",
      "material_read",
      "investigation_delegate",
    ]) {
      await expect(
        process
          .locator('[aria-label="依据来源"]')
          .getByText(new RegExp(`${tool} · 收到返回`))
          .first(),
      ).toBeAttached();
    }
    const workerTasks = process.locator(".activity-list").getByRole("listitem");
    for (const role of ["代码 Agent", "日志 Agent"]) {
      await expect(
        workerTasks.filter({ hasText: new RegExp(`${role} · 已返回`) }),
      ).toBeVisible();
    }
    expect(uploads).toEqual([]);
    expect(new Set(requests)).toEqual(new Set(["GET /status"]));

    const completed = await page.evaluate(async (question) => {
      const projects = await (await fetch("/api/team/projects")).json();
      const project = projects.find(
        (entry: { name: string }) => entry.name === "个人工作区",
      );
      const history = await (
        await fetch(`/api/team/personal/history?projectId=${project.id}`)
      ).json();
      const item = history.find(
        (row: { title: string }) => row.title === question,
      );
      const response = await fetch(`/api/team/incidents/${item.id}`);
      const { materials }: { materials: { id: string; name: string }[] } =
        await response.json();
      const receipts: {
        source_name: string;
        status: string;
        material_id: string | null;
      }[] = await (
        await fetch(`/api/team/incidents/${item.id}/collections`)
      ).json();
      return receipts
        .filter(
          ({ status, material_id }) => status === "completed" && material_id,
        )
        .map((row) => ({
          source: row.source_name,
          name: materials.find(({ id }) => id === row.material_id)?.name,
        }));
    }, question);
    expect(completed.map(({ source }) => source)).toEqual(
      expect.arrayContaining(["orders", "订单状态页"]),
    );
    await expect(
      page.locator(".turn-files button").filter({ hasText: /collection-/ }),
    ).toHaveCount(completed.length);
    const otherMaterials = page.getByText("其他已保存材料", { exact: true });
    if (await otherMaterials.isVisible()) await otherMaterials.click();
    const panel = page.getByRole("complementary", { name: "证据详情" });
    const texts: string[] = [];
    for (const row of completed) {
      expect(row.name).toBeTruthy();
      await page.getByRole("button", { name: row.name, exact: true }).click();
      await expect(
        panel.getByRole("heading", { name: "证据原文" }),
      ).toBeVisible();
      await expect(panel.locator(".code-line").first()).toBeVisible();
      texts.push(await panel.innerText());
      await panel.getByRole("button", { name: "关闭证据" }).click();
    }
    expect(texts.join("\n")).toContain("export const orderTimeoutMs = 4500;");
    expect(texts.join("\n")).toContain(
      "Synthetic platform observation: order queue is paused.",
    );
  } finally {
    if (platform.listening)
      await new Promise<void>((resolve) => platform.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("窄屏以远程路径添加 SSH 调查对象并显示项目背景说明", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  await page.getByRole("button", { name: "选择调查对象", exact: true }).click();
  await page.getByRole("button", { name: "新增对象", exact: true }).click();
  const form = page.getByRole("dialog", { name: "新增调查对象" });
  await form.getByLabel("对象类型").selectOption("ssh-logs");
  await expect(form.getByText(/SSH 配置名称连接远程主机/)).toBeVisible();
  await form.getByLabel("服务器连接（SSH配置名称）").fill("fixture-orders");
  await form.getByLabel("远程日志路径").fill("/srv/orders/log/app.log");
  await form
    .getByLabel(/远程归档路径/)
    .fill("/srv/orders/log/archive/*.log.gz");
  await expect(form.getByLabel("SSH 配置文件路径（选填）")).toBeHidden();
  await form.getByText("高级选项", { exact: true }).click();
  await form
    .getByLabel("SSH 配置文件路径（选填）")
    .fill("/tmp/fixture-ssh-config");
  await expect(form.getByText(/环境仅用于划分调查范围/)).toBeVisible();
  const bounds = await form.evaluate((element) => ({
    dialog: element.getBoundingClientRect().right,
    width: element.scrollWidth,
    client: element.clientWidth,
    viewport: innerWidth,
  }));
  expect(bounds.dialog).toBeLessThanOrEqual(bounds.viewport);
  expect(bounds.width).toBeLessThanOrEqual(bounds.client);
  await test.info().attach("窄屏远程日志调查对象", {
    body: await page.screenshot(),
    contentType: "image/png",
  });
  await form.getByRole("button", { name: "保存对象", exact: true }).click();
  const targets = page.getByRole("dialog", { name: "调查对象", exact: true });
  await targets.getByLabel("允许本次调查读取：fixture-orders").check();
  await targets
    .getByRole("button", { name: "编辑：fixture-orders", exact: true })
    .click();
  const edit = page.getByRole("dialog", { name: "编辑调查对象" });
  await expect(edit.getByLabel("远程日志路径")).toHaveValue(
    "/srv/orders/log/app.log",
  );
  await edit.getByText("高级选项", { exact: true }).click();
  await expect(edit.getByLabel("SSH 配置文件路径（选填）")).toHaveValue(
    "/tmp/fixture-ssh-config",
  );
  await edit.getByRole("button", { name: "返回", exact: true }).click();
  await targets.getByRole("button", { name: "完成", exact: true }).click();
  await page.getByRole("button", { name: "项目资料", exact: true }).click();
  await page
    .getByRole("button", { name: "仓库外的背景与排查约定", exact: true })
    .click();
  const background = page.getByRole("dialog", {
    name: "仓库外的背景与排查约定",
  });
  await expect(background.getByText(/使用所选版本/)).toBeVisible();
  await expect(background.getByText(/用本次证据核实/)).toBeVisible();
  await expect(background.getByText(/线上部署差异/)).toBeVisible();
});
