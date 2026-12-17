import { expect, test } from "@playwright/test";
import { setupDeterministicMocks } from "./helpers/mock-network";
import { SYNTHETIC_ACCOUNT_ID, SYNTHETIC_UPSTREAM_OK } from "../fixtures/synthetic-data";

test("the viewer keeps Close away from window controls and returns to the chat", async ({ page }) => {
  await setupDeterministicMocks(page, { messagesMap: { "101": {
    ok: true, accountId: SYNTHETIC_ACCOUNT_ID, conversationKey: "group:101",
    messages: ["9100", "9101"].map((id, index) => ({
      id, time: 1700000500 + index, fids: [id], media_type: 1, sender_id: 9002,
    })),
    hasMore: false, nextCursor: null, upstream: SYNTHETIC_UPSTREAM_OK,
  } } });
  await page.route("**/api/message-image?*", route => route.fulfill({ path: "src-tauri/app-icon.png" }));
  await page.setViewportSize({ width: 1080, height: 720 });
  await page.goto("/");
  await page.getByTestId("conversation-group-101").click();
  const thumbnail = page.getByTestId("message-9101").getByRole("img", { name: "消息图片" });
  const viewer = page.getByRole("dialog", { name: "图片预览" });
  const close = viewer.getByRole("button", { name: "关闭 (ESC)" });
  await thumbnail.click();
  await expect(viewer.getByText("2 / 2")).toBeVisible();
  for (const size of [{ width: 1080, height: 720 }, { width: 840, height: 560 }]) {
    await page.setViewportSize(size);
    await expect(close).toBeInViewport({ ratio: 1 });
    const bounds = await close.boundingBox();
    expect(bounds!.y).toBeGreaterThan(size.height * 0.8);
    expect(bounds!.x + bounds!.width).toBeLessThan(size.width - 80);
    await expect(close).toHaveText("关闭");
    const tools = viewer.getByRole("group", { name: "图片工具" });
    await expect(tools.getByRole("button", { name: "使用系统应用打开原图" })).toBeInViewport({ ratio: 1 });
    await expect(tools.getByRole("button", { name: "关闭 (ESC)" })).toBeVisible();
    const photo = viewer.getByRole("img", { name: "图片预览" });
    await expect.poll(() => photo.evaluate((image: HTMLImageElement) => image.naturalHeight)).toBeGreaterThan(0);
    const image = await photo.boundingBox();
    expect(image!.y + image!.height).toBeLessThan((await tools.boundingBox())!.y);
  }
  await viewer.getByRole("button", { name: "放大 (+)", exact: true }).click();
  await page.keyboard.press("ArrowLeft");
  await expect(viewer.getByText("1 / 2")).toBeVisible();
  await expect(viewer.getByText("100%")).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(viewer.getByText("2 / 2")).toBeVisible();
  await page.keyboard.press("ArrowUp");
  await expect(viewer.getByText("125%")).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(viewer.getByText("100%")).toBeVisible();
  await viewer.getByRole("img", { name: "图片预览" }).click({ button: "right" });
  const menu = page.getByRole("menu", { name: "图片操作" });
  await expect(menu).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(viewer.getByText("100%")).toBeVisible();
  await viewer.getByRole("button", { name: "上一张" }).click();
  await expect(viewer.getByText("1 / 2")).toBeVisible();
  await close.click();
  await expect(viewer).toHaveCount(0);
  await thumbnail.click();
  await expect(viewer).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
  await thumbnail.click();
  await viewer.click({ position: { x: 30, y: 50 } });
  await expect(viewer).toHaveCount(0);
  await expect(thumbnail).toBeVisible();
});

test("the chat tries the original and the viewer retries, zooms and saves it", async ({ page }) => {
  const imageUrl = "https://upload.api.weibo.com/2/mss/msget?fid=12345&source=209678993";
  await setupDeterministicMocks(page, { messagesMap: { "101": {
    ok: true, accountId: SYNTHETIC_ACCOUNT_ID, conversationKey: "group:101",
    messages: [{ id: "9100", time: 1700000500, imageUrl, media_type: 1, sender_id: 9002 }],
    hasMore: false, nextCursor: null, upstream: SYNTHETIC_UPSTREAM_OK,
  } } });
  let originalRequests = 0;
  await page.route("**/api/message-image?*", async route => {
    const target = new URL(route.request().url()).searchParams.get("url");
    if (!target?.startsWith(imageUrl)) return route.fallback();
    const original = new URL(target).searchParams.get("imageType") === "origin";
    if (original && ++originalRequests <= 2) return route.fulfill({ status: 503, body: "" });
    const width = original ? 2400 : 320;
    await route.fulfill({ contentType: "image/svg+xml",
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${width / 2}"/>` });
  });
  let savedUrl: string | undefined;
  await page.route("**/api/file", async route => {
    savedUrl = route.request().postDataJSON().source.url;
    await route.fulfill({ json: { ok: true, file: { filename: "picture.png" } } });
  });
  await page.goto("/");
  await page.getByTestId("conversation-group-101").click();
  const thumbnail = page.getByRole("img", { name: "消息图片", exact: true });
  await expect.poll(() => thumbnail.evaluate((im: HTMLImageElement) => im.naturalWidth)).toBe(320);
  expect(originalRequests).toBe(1);
  await thumbnail.click();
  const viewer = page.getByRole("dialog", { name: "图片预览" });
  const photo = viewer.getByRole("img", { name: "图片预览" });
  await expect(viewer.getByText("原图加载失败，显示预览图")).toBeVisible();
  await expect.poll(() => photo.evaluate((im: HTMLImageElement) => im.naturalWidth)).toBe(320);
  await viewer.getByRole("button", { name: "重试" }).click();
  await expect.poll(() => photo.evaluate((im: HTMLImageElement) => im.naturalWidth)).toBe(2400);
  const fitted = await photo.evaluate((im: HTMLImageElement) => im.clientWidth);
  await viewer.getByRole("button", { name: "放大 (+)", exact: true }).click();
  await expect.poll(() => photo.evaluate((im: HTMLImageElement) => im.clientWidth)).toBeGreaterThan(fitted * 1.2);
  expect(originalRequests).toBe(3);
  await viewer.getByRole("button", { name: "保存图片" }).click();
  await expect.poll(() => savedUrl).toBe(imageUrl + "&imageType=origin");
  await viewer.getByRole("button", { name: "关闭 (ESC)" }).click();
  await expect.poll(() => thumbnail.evaluate((im: HTMLImageElement) => im.naturalWidth)).toBe(2400);
});
