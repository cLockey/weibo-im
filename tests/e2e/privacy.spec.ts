import { expect, test } from "@playwright/test";
import { setupDeterministicMocks } from "./helpers/mock-network";

test("startup is blank, clicking either active row closes it without losing drafts", async ({ page }) => {
  const { getRecordedReads } = await setupDeterministicMocks(page);
  let loads = 0;
  page.on("request", request => {
    if (new URL(request.url()).pathname === "/api/weibo/messages") loads++;
  });
  await page.goto("/");
  const group = page.getByTestId("conversation-group-101");
  const dm = page.getByTestId("conversation-dm-303");
  const blank = page.getByTestId("empty-conversation");
  const draft = page.getByRole("textbox", { name: "消息内容" });
  await expect(group).toBeVisible();
  await expect(blank).toBeEmpty();
  await expect(draft).toHaveCount(0);
  expect(getRecordedReads()).toHaveLength(0);
  expect(loads).toBe(0);
  for (const row of [group, dm]) {
    await row.click();
    await expect(row).toHaveAttribute("aria-pressed", "true");
    await expect(draft).toBeEmpty();
    await draft.fill("还没发出去");
    await row.click();
    await expect(row).toHaveAttribute("aria-pressed", "false");
    await expect(blank).toBeVisible();
    await expect(draft).toHaveCount(0);
  }
  await group.click();
  await expect(draft).toHaveText("还没发出去");
  await page.reload();
  await expect(group).toBeVisible();
  await expect(blank).toBeVisible();
});
