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

for (const video of [false, true]) {
  test(`${video ? "video" : "file"} keeps a pending download across remounts and allows retry`, async ({ page }) => {
    const original = FILE_MESSAGES.messages[0];
    const message = video ? { ...original, media_type: 10, fids: ["70016"] } : original;
    await setupDeterministicMocks(page, { messagesMap: {
      "101": { ...FILE_MESSAGES, messages: [message] },
      "202": { ...FILE_MESSAGES, conversationKey: "group:202" },
    } });
    await page.route("**/api/video?*", route => route.fulfill({ status: 204 }));
    const attempts = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const actions: string[] = [];
    await page.route("**/api/file*", async (route, request) => {
      if (request.method() !== "POST") {
        await route.fulfill({ json: { file: { filename: "pending.txt", byteLength: 12 }, download: null } });
        return;
      }
      const index = actions.push(request.postDataJSON().action) - 1;
      await attempts[index]?.promise;
      if (index === 0) {
        await route.fulfill({ status: 502, json: { error: { message: "Source unavailable" } } });
      } else {
        await route.fulfill({ json: { file: { filename: "saved.txt", byteLength: 12 }, download: { status: "saved" } } });
      }
    });
    await page.goto("/");
    const openPlayer = page.getByTitle("播放视频");
    const file = page.locator('[data-slot="message-file-download"]');
    const action = video ? page.getByTitle("下载视频") : file;
    if (video) await openPlayer.click();
    for (const [index, attempt] of attempts.entries()) {
      await action.click();
      await expect.poll(() => actions.length).toBe(index + 1);
      await expect(action).toBeDisabled();
      if (video) {
        await page.getByTitle("关闭视频").click();
        await expect(action).toHaveCount(0);
        await openPlayer.click();
      } else {
        await page.getByTestId("conversation-group-202").click();
        await expect(page.getByTestId("message-pane")).toHaveAttribute("data-conversation-key", "group:202");
        await expect(file).toBeEnabled();
        await page.getByTestId("conversation-group-101").click();
      }
      await expect(action).toBeDisabled();
      attempt.resolve();
      if (index === 0) {
        await expect(page.getByText("Source unavailable")).toBeVisible();
        await expect(action).toBeEnabled();
      }
    }
    if (video) await expect(page.getByTitle("在访达中显示视频")).toBeEnabled();
    else await expect(file).toHaveText("打开");
    await expect(page.getByText("Source unavailable")).toHaveCount(0);
    expect(actions).toEqual(["download", "download"]);
  });
}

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
