import { expect, test } from "@playwright/test";
import { setupDeterministicMocks } from "./helpers/mock-network";
import { SYNTHETIC_ACCOUNT_ID, SYNTHETIC_UPSTREAM_OK } from "../fixtures/synthetic-data";

const attachmentUrl =
  "https://upload.api.weibo.com/2/mss/msget?fid=synthetic_file_fid&source=209678993";

const FILE_MESSAGES = {
  ok: true,
  accountId: SYNTHETIC_ACCOUNT_ID,
  conversationKey: "group:101",
  messages: [
    {
      id: "9201",
      mid: "9201",
      type: 321,
      text: "文件消息",
      content: "文件消息",
      media_type: 5,
      fids: ["synthetic_file_fid"],
      time: 1700000600,
      sender_id: "9001",
      from_uid: "9001",
      sender_screen_name: "群主甲",
      recall_status: 0,
      isSelf: false,
    },
  ],
  upstream: SYNTHETIC_UPSTREAM_OK,
  hasMore: false,
  nextCursor: null,
};

test("file download persists, opens in the file manager, and recovers from stale paths", async ({
  page,
}) => {
  await setupDeterministicMocks(page, { messagesMap: { "101": FILE_MESSAGES } });

  let savedUrl = "";
  let downloaded = false;
  let exists = false;
  let downloadPosts = 0;
  let revealPosts = 0;
  let savedFilename = "九月操作心得.docx";
  let failDownload = false;
  await page.route("**/api/file*", async (route, request) => {
    if (request.method() === "POST") {
      const body = JSON.parse(request.postData() || "{}") as {
        action?: string;
        messageId?: string;
        url?: string;
      };
      expect(body.messageId).toBe("9201");
      savedUrl = body.url || "";
      if (body.action === "reveal") {
        revealPosts += 1;
        if (!exists) {
          downloaded = false;
          await route.fulfill({
            status: 404,
            contentType: "application/json",
            body: JSON.stringify({
              ok: false,
              error: { code: "FILE_NOT_FOUND", message: "文件已被移动或删除，请重新下载" },
            }),
          });
          return;
        }
      } else {
        downloadPosts += 1;
        await new Promise((resolve) => setTimeout(resolve, 75));
        if (failDownload) {
          await route.fulfill({
            status: 502,
            contentType: "application/json",
            body: JSON.stringify({
              ok: false,
              error: { code: "UPSTREAM_ERROR", message: "文件下载失败，请稍后重试" },
            }),
          });
          return;
        }
        downloaded = true;
        exists = true;
        savedFilename = downloadPosts === 1
          ? "九月操作心得.docx"
          : "九月操作心得 (1).docx";
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          file: { filename: savedFilename, byteLength: 446669 },
          download: { status: "saved" },
        }),
      });
      return;
    }

    const requestUrl = new URL(request.url());
    if (requestUrl.searchParams.get("statusOnly") === "1" && !exists) {
      downloaded = false;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        ok: true,
        file: downloaded ? {
          filename: savedFilename,
          byteLength: 446669,
          contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        } : requestUrl.searchParams.get("statusOnly") === "1" ? null : {
          filename: "九月操作心得.docx",
          byteLength: 446669,
          contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        },
        download: downloaded ? { status: "saved" } : null,
      }),
    });
  });

  await page.goto("/");
  await page.getByTestId("conversation-group-101").click();

  const row = page.getByTestId("message-9201");
  const file = row.locator('[data-slot="message-file"]');
  await expect(file).toBeVisible();
  await expect(file).toContainText("九月操作心得.docx");
  await expect(file).toContainText("436.2 KB");
  await expect(row.locator('[data-slot="message-image"]')).toHaveCount(0);

  const action = file.locator('[data-slot="message-file-download"]');
  await action.evaluate((button: HTMLButtonElement) => {
    button.click();
    button.click();
  });
  await expect(file).toContainText("已保存到下载文件夹 · 436.2 KB");
  await expect(action).toContainText("打开");
  expect(downloadPosts).toBe(1);
  expect(savedUrl).toBe(attachmentUrl);

  // A fresh renderer (conversation remount/app restart) recovers the durable record without a
  // second download, including the real collision-resolved filename.
  await page.reload();
  await page.getByTestId("conversation-group-101").click();
  const restoredFile = page.getByTestId("message-9201").locator('[data-slot="message-file"]');
  const restoredAction = restoredFile.locator('[data-slot="message-file-download"]');
  await expect(restoredAction).toContainText("打开");
  await restoredAction.click();
  await expect.poll(() => revealPosts).toBe(1);
  await expect(restoredFile).toContainText("已保存到下载文件夹");
  await expect(restoredAction).toBeEnabled();

  // Foreground validation notices a file moved while the app was inactive.
  exists = false;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(restoredAction).toContainText("下载");
  await expect(restoredFile).toContainText("文件已被移动或删除，请重新下载");

  await restoredAction.click();
  await expect(restoredFile).toContainText("九月操作心得 (1).docx");
  await expect(restoredAction).toContainText("打开");

  // The server rechecks immediately before opening, closing the focus-check/open race.
  exists = false;
  await restoredAction.click();
  await expect(restoredAction).toContainText("下载");
  await expect(restoredFile).toContainText("文件已被移动或删除，请重新下载");

  failDownload = true;
  await restoredAction.click();
  await expect(restoredAction).toContainText("下载");
  await expect(restoredFile).toContainText("文件下载失败，请稍后重试");
});
