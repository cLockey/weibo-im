import { expect, test, type Page } from "@playwright/test";
import { setupDeterministicMocks } from "./helpers/mock-network";

async function askFakeAgent(page: Page, prompt: string) {
  await setupDeterministicMocks(page);
  await page.goto("/");
  await page.getByTestId("conversation-group-101").click();
  await page.getByTestId("agent-panel-toggle").click();
  await page.getByTestId("agent-composer-input").fill(prompt);
  await page.getByTestId("agent-send").click({ timeout: 30000 });
  const answer = page.getByTestId("agent-entry-text").first();
  await expect(answer).toContainText("echo:", { timeout: 30000 });
  await expect(page.getByTestId("agent-busy")).toHaveCount(0);
  return answer;
}

test("Agent context menus copy the prompt, raw answer, selection and link separately", async ({ page }) => {
  // Keep the test independent of OS permissions and the user's clipboard.
  await page.addInitScript(() => {
    let text = "";
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (value: string) => { text = value; },
        readText: async () => text,
      },
    });
  });
  const prompt = "[markdown] 总结这周的活动";
  const answer = await askFakeAgent(page, prompt);
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());

  await page.getByTestId("agent-entry-user").click({ button: "right" });
  const promptMenu = page.getByRole("menu", { name: "提问操作" });
  await promptMenu.getByRole("menuitem", { name: "复制消息文字" }).click();
  await expect.poll(clipboard).toBe(prompt);

  await answer.locator("pre").click({ button: "right" });
  const menu = page.getByRole("menu", { name: "回复操作" });
  await menu.getByRole("menuitem", { name: "复制消息文字" }).click();
  await expect.poll(clipboard).toContain("三条**重点**");
  expect(await clipboard()).toContain("```bash\nweibo-im messages");

  const emphasis = answer.locator("strong").first();
  await emphasis.scrollIntoViewIfNeeded();
  await emphasis.evaluate(element => window.getSelection()?.selectAllChildren(element));
  await emphasis.click({ button: "right" });
  await menu.getByRole("menuitem", { name: "复制所选文字" }).click();
  await expect.poll(clipboard).toBe("重点");

  await answer.getByRole("link", { name: "活动说明" }).click({ button: "right" });
  await expect(menu.getByText("复制所选文字")).toHaveCount(0);
  await menu.getByRole("menuitem", { name: "复制链接地址" }).click();
  await expect.poll(clipboard).toBe("https://example.com/activity");
});

test("Agent attachment actions use the local record and leave summaries in the draft", async ({ page }) => {
  const id = "a32d".repeat(16);
  const actions: string[] = [];
  const filename = "讨论摘要.pdf";
  const preview = { text: "样本 1234\n<script>不要执行</script>", truncated: true };
  let canOpen = true;
  let denied = false;
  await page.route("**/api/attachments", async route => {
    expect(route.request().method()).toBe("POST");
    const body = route.request().postDataJSON();
    expect(body).toEqual({ id, action: expect.any(String) });
    actions.push(body.action);
    if (denied) {
      await route.fulfill({ status: 403, json: { ok: false, error: { code: "FILE_FORBIDDEN", message: "当前账号无权读取" } } });
      return;
    }
    await route.fulfill({ json: {
      ok: true,
      file: { filename, size: 1234, mimeType: "application/pdf", canOpen },
      preview: body.action === "preview" ? preview : undefined,
      cancelled: body.action === "saveAs",
    } });
  });
  const answer = await askFakeAgent(page, `[查看附件](/api/attachments/${id})`);
  const card = answer.getByRole("button", { name: "查看附件" });
  await expect(card).toBeVisible();
  expect(actions).toEqual([]);
  const input = page.getByTestId("agent-composer-input");
  await input.fill("保留我的草稿");
  await card.click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText(filename);
  expect(actions.every(action => action === "info")).toBe(true);

  await dialog.getByRole("button", { name: "预览" }).click();
  await expect(dialog.getByRole("region", { name: "附件预览" })).toContainText(preview.text);
  await expect(dialog.locator("script")).toHaveCount(0);
  await expect(dialog).toContainText("仅预览部分内容");
  await dialog.getByRole("button", { name: "打开", exact: true }).click();
  await dialog.getByRole("button", { name: "打开所在文件夹" }).click();
  await dialog.getByRole("button", { name: "另存为" }).click();
  await expect(dialog).toContainText("已取消另存为");
  await dialog.getByRole("button", { name: "总结" }).click();
  await expect(dialog).toBeHidden();
  expect(actions.filter(action => action !== "info")).toEqual(["preview", "open", "reveal", "saveAs", "preview"]);
  await expect(input).toHaveValue(/^保留我的草稿\n\n请仅根据以下附件内容/);
  expect(await input.inputValue()).toContain("> 样本 1234\n> <script>不要执行</script>");
  await expect(page.getByTestId("agent-entry-user")).toHaveCount(1);

  denied = true;
  await card.click();
  await expect(dialog.getByRole("alert")).toHaveText("当前账号无权读取");
  await expect(dialog.getByRole("button", { name: "预览" })).toHaveCount(0);
  denied = false;
  canOpen = false;
  await dialog.getByRole("button", { name: "重试" }).click();
  await expect(dialog).toContainText(filename);
  await expect(dialog.getByRole("button", { name: "打开", exact: true })).toHaveCount(0);
});
