import { test, expect } from "@playwright/test";

test("stale verification form and stale retraction cannot act on a newer viewed version", async ({
  page,
  context,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "载入合成示例" }).click();
  const created = page.waitForResponse(
    (r) =>
      r.url().endsWith("/api/investigations") &&
      r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "开始调查", exact: true }).click();
  const { id } = await (await created).json();
  await expect(page.getByTestId("investigation-status")).toHaveText("调查完成");
  const other = await context.newPage();
  await other.goto("/");
  async function request(path: string, data?: unknown) {
    return other.evaluate(
      async ({ path, data }) => {
        const bootstrap = await (await fetch("/api/bootstrap")).json();
        const response = await fetch("/api" + path, {
          method: data === undefined ? "GET" : "POST",
          headers: {
            "content-type": "application/json",
            "x-csrf-token": bootstrap.csrf,
          },
          body: data === undefined ? undefined : JSON.stringify(data),
        });
        return { status: response.status, body: await response.json() };
      },
      { path, data },
    );
  }
  const path = "/investigations/" + id;
  const original = (await request(path)).body;
  await page.bringToFront();
  await page
    .getByLabel("人工验证结果")
    .fill("合成测试：此结论仅对应填写时查看的报告。");
  expect(
    (
      await request(path + "/input", {
        kind: "message",
        payload: { text: "补充核对超时日志，并保持材料范围。" },
      })
    ).status,
  ).toBe(200);
  await expect
    .poll(async () => {
      const current = (await request(path)).body;
      return (
        current.scope.revision > original.scope.revision &&
        current.status === "completed"
      );
    })
    .toBe(true);
  await expect(
    page.getByText(
      "报告或经验已更新。当前验证结果仍绑定填写时的版本，请重新查看后填写。",
    ),
  ).toBeVisible();
  const rejected = page.waitForResponse(
    (r) => r.url().endsWith("/confirm") && r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "确认经验", exact: true }).click();
  const conflict = await rejected;
  expect(conflict.status()).toBe(409);
  expect(conflict.request().postDataJSON()).toMatchObject(
    original.experienceView,
  );
  const after = (await request(path)).body;
  expect(after.scope.revision).toBeGreaterThan(original.scope.revision);
  expect(
    after.experiences.filter((e: any) => e.status === "confirmed"),
  ).toHaveLength(0);
  await page.getByRole("button", { name: "重新查看并填写验证结果" }).click();
  await page
    .getByLabel("人工验证结果")
    .fill("合成测试：重新查看当前报告并验证日志观察。");
  await page.getByRole("button", { name: "确认经验", exact: true }).click();
  await expect(page.getByTestId("memory-status")).toHaveText("已确认");
  const confirmed = (await request(path)).body.experienceView;
  expect(
    (
      await request(path + "/confirm", {
        ...confirmed,
        outcome: "另一页面复核当前版本",
      })
    ).status,
  ).toBe(200);
  expect((await request(path + "/retract", confirmed)).status).toBe(409);
  const latest = (await request(path)).body;
  expect(latest.experiences[0]).toMatchObject({
    id: confirmed.experienceId,
    status: "confirmed",
    revision: confirmed.experienceRevision + 1,
  });
  await page.waitForResponse(
    async (response) =>
      response.request().method() === "GET" &&
      response.url().endsWith("/api" + path) &&
      (await response.json()).experienceView.experienceRevision ===
        latest.experienceView.experienceRevision,
  );
  await page.getByRole("button", { name: "撤回经验", exact: true }).click();
  await expect(page.getByTestId("memory-status")).toHaveText("已撤回");
  await other.close();
});
