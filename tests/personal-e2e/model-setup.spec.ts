import { expect, test } from "@playwright/test";

test("本机配置模型后保留问题、资料和已选对象，直到手动启动", async ({
  page,
}) => {
  let saved = false;
  let renewed = false;
  const unexpected: string[] = [];
  const user = {
    id: "u",
    display_name: "使用者",
    username: "local",
    is_admin: true,
  };
  const preset = {
    id: "gateway",
    label: "本机测试网关",
    protocol: "chat-completions",
    model: "",
    baseUrl: "",
    currency: "USD",
    priceSource: "",
    maxInputTokens: 32000,
    maxOutputTokens: 4096,
  };
  await page.route("**/api/team/**", async (route) => {
    const request = route.request(),
      path = new URL(request.url()).pathname.replace("/api/team/", "");
    if (path === "local-session") {
      if (saved) {
        expect(request.postDataJSON()).toEqual({ expectedOwner: user.id });
        renewed = true;
      }
      return route.fulfill({ json: { localPersonal: true } });
    }
    if (path === "me") {
      if (saved && !renewed)
        return route.fulfill({
          status: 401,
          headers: { "x-personal-session": "renew" },
          json: { error: "请先登录" },
        });
      return route.fulfill({
        json: {
          user,
          csrf: renewed ? "after" : "before",
          localPersonal: true,
          canSetupModel: !saved,
          modelEnabled: saved,
          modelMode: saved ? "real" : "manual",
        },
      });
    }
    if (path === "personal/workspace") {
      expect(request.headers()["x-csrf-token"]).toBe(
        renewed ? "after" : "before",
      );
      return route.fulfill({
        json: {
          projectId: "p",
          projects: [{ id: "p", name: "本机工作区", role: "admin" }],
          demoPeriod: null,
          modelCatalog: saved
            ? {
                defaultId: "gateway",
                routes: [
                  {
                    ...preset,
                    model: "fixture",
                    provider: "custom",
                    available: true,
                  },
                ],
              }
            : { defaultId: null, routes: [] },
        },
      });
    }
    if (path === "personal/history" || path === "personal/basis")
      return route.fulfill({ json: [] });
    if (path === "projects/p/sources")
      return route.fulfill({
        json: [
          {
            id: "source",
            name: "测试入口",
            revision: 1,
            kind: "web",
            enabled: true,
            environment: "local",
            capabilities: {},
          },
        ],
      });
    if (path === "personal/model-setup") {
      if (request.method() === "GET")
        return route.fulfill({
          json: {
            presets: [
              {
                ...preset,
                id: "deepseek",
                label: "DeepSeek",
                credentialEnv: "DEEPSEEK_API_KEY",
                hasExistingCredential: false,
              },
              {
                ...preset,
                id: "gpt",
                label: "GPT",
                credentialEnv: "OPENAI_API_KEY",
                hasExistingCredential: true,
              },
              preset,
            ],
          },
        });
      const data = request.postDataJSON();
      expect(data).toMatchObject({
        preset: "gateway",
        model: "fixture",
        protocol: "chat-completions",
        currency: "USD",
        priceConfirmed: true,
        totalAmount: "5",
        runAmount: "1",
        maxCalls: 4,
        price: {
          inputRate: "500000",
          cacheReadRate: "110000",
          outputRate: "2000000",
          cacheWriteRate: "500000",
        },
        apiKey: "synthetic-only",
      });
      saved = true;
      return route.fulfill({ json: { saved: true } });
    }
    unexpected.push(path);
    return route.fulfill({
      status: 404,
      json: { error: "Unexpected request" },
    });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "设置", exact: true }).click();
  const settings = page.getByRole("dialog", { name: "设置", exact: true });
  await expect(
    settings.getByRole("button", { name: "配置模型" }),
  ).toBeVisible();
  await expect(settings.getByText(/修改我的密码|退出登录/)).toHaveCount(0);
  await settings.getByRole("button", { name: "完成" }).click();
  await page
    .getByRole("button", { name: "进入 本机工作区", exact: true })
    .click();
  const start = page.getByRole("button", { name: "开始调查", exact: true });
  const question = page.getByLabel("描述问题", { exact: true });
  await expect(start).toBeDisabled();
  await question.fill("合成问题：日志记录了什么？");
  await question.press("Control+Enter");
  await page.getByRole("button", { name: "选择调查对象", exact: true }).click();
  const sources = page.getByRole("dialog", { name: "调查对象", exact: true });
  await sources.getByLabel("允许本次调查读取：测试入口").check();
  await sources.getByRole("button", { name: "完成", exact: true }).click();
  await page.getByRole("button", { name: "补充资料", exact: true }).click();
  const material = page.getByRole("dialog", { name: "补充资料", exact: true });
  await material.getByLabel("资料名称").fill("测试日志");
  await material.getByLabel("资料内容").fill("sample log");
  await material.getByRole("button", { name: "添加到调查" }).click();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "配置模型", exact: true }).click();
  const setup = page.getByRole("dialog", { name: "配置模型", exact: true });
  await expect(setup.getByLabel("服务商")).toHaveValue("deepseek");
  await expect(setup.getByLabel("凭据来源")).toHaveCount(0);
  await expect(setup.getByLabel("API Key", { exact: true })).toHaveAttribute(
    "required",
    "",
  );
  await setup.getByLabel("服务商").selectOption("gpt");
  await setup.getByLabel("凭据来源").selectOption("env");
  await expect(setup.getByLabel("API Key", { exact: true })).toHaveCount(0);
  await setup.getByLabel("服务商").selectOption("gateway");
  expect(
    await setup.evaluate((node) => node.scrollWidth <= node.clientWidth),
  ).toBe(true);
  await setup.getByLabel("模型 ID").fill("fixture");
  await setup.getByLabel("接口地址").fill("http://127.0.0.1:9999");
  const key = setup.getByLabel("API Key");
  await expect(key).toHaveAttribute("type", "password");
  await key.fill("synthetic-only");
  await setup.getByLabel("价格来源网址").fill("http://127.0.0.1:9999/prices");
  for (const [label, value] of [
    ["未缓存输入", "0.5"],
    ["输出", "2"],
    ["缓存读取", "0.11"],
    ["缓存写入", "0.5"],
    ["工作台总额度（USD）", "5"],
    ["单次调查额度（USD）", "1"],
    ["调用次数上限", "4"],
  ])
    await setup.getByLabel(label, { exact: true }).fill(value);
  await setup.getByRole("button", { name: "保存配置" }).click();
  expect(saved).toBe(false);
  await setup.getByRole("checkbox").check();
  await setup.getByRole("button", { name: "保存配置" }).click();
  await expect(setup.getByRole("status")).toContainText("已可用于调查");
  await setup.getByRole("button", { name: "返回调查" }).click();
  await expect(page.getByRole("combobox", { name: "调查模型" })).toHaveValue(
    "gateway",
  );
  await expect(question).toHaveValue("合成问题：日志记录了什么？");
  await expect(
    page.getByRole("button", { name: "移除 测试日志" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "移除调查对象 测试入口" }),
  ).toBeVisible();
  await expect(start).toBeEnabled();
  expect(renewed).toBe(true);
  expect(unexpected).toEqual([]);
  expect(
    await page.evaluate(() => JSON.stringify([localStorage, sessionStorage])),
  ).not.toContain("synthetic-only");
});
