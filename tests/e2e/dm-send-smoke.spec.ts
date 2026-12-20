import { expect, test } from "@playwright/test";
import { SYNTHETIC_ACCOUNT_ID } from "../fixtures/synthetic-data";
import { setupDeterministicMocks } from "./helpers/mock-network";

test("direct message composer posts text to the dm route", async ({ page }) => {
  await setupDeterministicMocks(page);
  let body = "";
  await page.route("**/api/weibo/send", async (route) => {
    body = route.request().postData() ?? "";
    await route.fulfill({
      json: { ok: true, accountId: SYNTHETIC_ACCOUNT_ID, conversationKey: "dm:303" },
    });
  });
  await page.goto("/");
  await page.getByTestId("conversation-dm-303").click();
  const composer = page.getByRole("form", { name: "撰写消息" });
  await composer.getByRole("textbox").fill("收到 [微笑]");
  await composer.locator("button[type=submit]").click();
  await expect.poll(() => body).toContain("dm:303");
  expect(body).toContain("收到 [微笑]");
  await expect(composer.getByRole("textbox")).toHaveText("");
});
