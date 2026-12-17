import { expect, test } from "@playwright/test";
import { setupDeterministicMocks } from "./helpers/mock-network";

for (const privacy of [false, true]) {
  test(`local history shows links and mentions only outside privacy mode (privacy=${privacy})`, async ({ page }) => {
    await setupDeterministicMocks(page);
    const url = "https://weibo.com/n/synthetic-author";
    await page.route("**/api/backup", route => {
      const { action } = route.request().postDataJSON();
      if (action === "threads") return route.fulfill({ json: [{ key: "group:101", name: "读书群" }] });
      return route.fulfill({ json: { items: [{
        key: "group:101", id: "101", time: 1700000000, sender: "发件人",
        text: "@群成员 看这里 " + url, quoteText: "@群成员 引用正文", attachments: [],
        links: [{ title: "作者的个人主页", url }],
      }], next: null } });
    });
    await page.goto("/");
    await expect(page.getByTestId("conversation-group-101")).toBeVisible();
    if (privacy) await page.getByRole("button", { name: "开启隐私模式" }).click();
    await page.getByRole("button", { name: "通知与系统偏好设置" }).click();
    await page.getByRole("button", { name: "本地历史" }).click();
    const item = page.getByRole("dialog", { name: "本地历史" }).getByRole("article");
    await expect(item).toContainText("引用正文");
    await expect(item).toContainText("看这里");
    if (privacy) {
      await expect(item).not.toContainText(/读书群|发件人|群成员|作者的个人主页|synthetic-author/);
      await expect(item).toContainText("@****");
      await expect(item.getByRole("link")).toHaveCount(0);
    } else {
      await expect(item).toContainText("@群成员");
      await expect(item.getByRole("link")).toHaveAttribute("href", url);
    }
  });
}

test("a partial backup keeps the ZIP visible and explains what to retry", async ({ page }) => {
  await setupDeterministicMocks(page);
  await page.route("**/api/backup", (route) =>
    route.fulfill({
      json: {
        id: "fixture",
        phase: "done",
        filename: "partial.zip",
        label: "备份已保存，部分内容未能完整迁移",
        backup: {
          threads: 2,
          count: 100,
          version: 2,
          coverage: { original: 1, thumbnail: 1, missing: 2 },
          losses: {
            threads: 0,
            skipped: 1,
            metadata: 0,
            core: 1,
            preview: 2,
            offline: 1,
            unavailable: 1,
            unreadable: 0,
            oversize: 0,
            thumbnail: 1,
          },
        },
      },
    }),
  );
  await page.goto("/");
  await page.getByRole("button", { name: "通知与系统偏好设置" }).click();
  await page.getByRole("button", { name: "导出备份" }).click();
  await page.getByRole("button", { name: "开始导出" }).click();
  await expect(page.getByText("partial.zip", { exact: true })).toBeVisible();
  await expect(page.getByText(/核心信息不全 1 条.*预览降级 2 条/)).toBeVisible();
  await expect(page.getByText(/检查文件权限和网络/)).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("an export error stays visible until retry, then success shows the saved ZIP", async ({ page }) => {
  await setupDeterministicMocks(page);
  let attempts = 0;
  await page.route("**/api/backup", async (route) => {
    const action = route.request().postDataJSON()?.action;
    if (action === "export") attempts++;
    const status =
      action === "export"
        ? { phase: "exporting", label: "正在读取本账号的聊天记录" }
        : attempts === 1
          ? { phase: "error", label: "磁盘空间不足，请释放空间后重试" }
          : { phase: "done", label: "已保存到下载文件夹", filename: "fixture.zip" };
    await route.fulfill({ json: { id: "fixture-job", ...status } });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "通知与系统偏好设置" }).click();
  await page.getByRole("button", { name: "导出备份" }).click();
  const start = page.getByRole("button", { name: "开始导出" });
  await start.click();
  await expect(page.getByRole("alert")).toContainText("磁盘空间不足");
  await expect(start).toHaveCount(0);
  await page.getByRole("button", { name: "返回重试" }).click();
  await start.click();
  await expect(page.getByText("fixture.zip", { exact: true })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("reconnects to the same export when a status response is lost", async ({ page }) => {
  await setupDeterministicMocks(page);
  const actions: string[] = [];
  const jobId = "fixture-export";
  await page.route("**/api/backup", async (route) => {
    const { action, id } = route.request().postDataJSON();
    actions.push(action);
    if (action === "export") {
      return route.fulfill({ json: { id: jobId, phase: "exporting", label: "正在读取" } });
    }
    expect(id).toBe(jobId);
    if (actions.length === 2) return route.abort("connectionreset");
    return route.fulfill({
      json: { id: jobId, phase: "done", label: "已保存到下载文件夹", filename: "reconnected.zip" },
    });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "通知与系统偏好设置" }).click();
  await page.getByRole("button", { name: "导出备份" }).click();
  await page.getByRole("button", { name: "开始导出" }).click();
  await expect(page.getByText("正在重新连接本地服务，确认任务结果…")).toBeVisible();
  await expect(page.getByText("reconnected.zip", { exact: true })).toBeVisible();
  expect(actions).toEqual(["export", "status", "status"]);
});
