import { test, expect } from "@playwright/test";
import { setupDeterministicMocks } from "./helpers/mock-network";
import { SYNTHETIC_MESSAGES_GROUP_101, SYNTHETIC_UPSTREAM_OK } from "../fixtures/synthetic-data";

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { release, promise };
}

test("ISO-04 verified: an actual in-flight A poll is aborted when switching to B", async ({ page }, testInfo) => {
  await setupDeterministicMocks(page);
  const pending = gate();
  const started = gate();
  await page.route("**/api/weibo/poll*", async route => {
    const parameters = new URL(route.request().url()).searchParams;
    if (parameters.get("activeId") !== "101") return route.fallback();
    started.release();
    await pending.promise;
    await route.fulfill({ json: { ok: true, upstream: SYNTHETIC_UPSTREAM_OK,
      accountId: "test-account", conversationKey: "group:101",
      newMessages: [{ id: "1004", content: "迟到的A轮询", time: 1700000999 }] } });
  });
  await page.goto("/");
  await page.getByTestId("conversation-group-101").click();
  await expect(page.getByTestId("message-1001")).toBeVisible();
  await started.promise;
  const aborted = page.waitForEvent("requestfailed", request => request.url().includes("/poll?") && request.url().includes("activeId=101"));
  await page.getByTestId("conversation-group-202").click();
  await aborted;
  pending.release();
  await expect(page.getByTestId("message-2001")).toBeVisible();
  await expect(page.getByTestId("message-1004")).toHaveCount(0);
  await expect(page.getByTestId("message-pane")).toHaveAttribute("data-conversation-key", "group:202");
  await page.screenshot({ path: testInfo.outputPath("actual-inflight-poll-isolation.png") });
});

test("READ-02 verified: pending keeps badge, failure keeps badge, manual retry clears it", async ({ page }, testInfo) => {
  await setupDeterministicMocks(page);
  const pending = gate();
  let attempts = 0;
  await page.route("**/api/weibo/read", async route => {
    const payload = route.request().postDataJSON();
    if (payload.id !== "202") return route.fallback();
    attempts += 1;
    if (attempts === 1) {
      await pending.promise;
      await route.fulfill({ status: 502, json: { ok: false, error: { code: "TEST_READ_ERROR", message: "同步失败" } } });
    } else {
      await route.fulfill({ json: { ok: true, accountId: "test-account", conversationKey: "group:202" } });
    }
  });
  await page.goto("/");
  await page.getByTestId("conversation-group-202").click();
  const badge = page.getByTestId("conversation-group-202").getByTestId("conversation-unread-badge");
  await expect.poll(() => attempts).toBe(1);
  await expect(badge).toHaveText("5");
  await expect(page.getByTestId("mark-read")).toBeDisabled();
  pending.release();
  await expect(page.getByTestId("read-error")).toBeVisible();
  await expect(badge).toHaveText("5");
  await page.getByTestId("mark-read").click();
  await expect(badge).toHaveCount(0);
  await expect(page.getByTestId("read-error")).toHaveCount(0);
  expect(attempts).toBe(2);
  await page.screenshot({ path: testInfo.outputPath("read-retry-confirmed.png") });
});

test("READ-05 verified: old acknowledgement leaves a new arrival unread until second confirmation", async ({ page }, testInfo) => {
  const initial = gate();
  const following = gate();
  let attempts = 0;
  await setupDeterministicMocks(page, { pollResponseMap: { "101": {
    ok: true, accountId: "test-account", conversationKey: "group:101",
    newMessages: [...SYNTHETIC_MESSAGES_GROUP_101.messages, {
      id: "1004", content: "确认期间的新消息", time: 1700000999, isSelf: false,
    }],
  } } });
  await page.route("**/api/weibo/read", async route => {
    if (route.request().postDataJSON().id !== "101") return route.fallback();
    attempts += 1;
    await (attempts === 1 ? initial.promise : following.promise);
    await route.fulfill({ json: { ok: true, accountId: "test-account", conversationKey: "group:101" } });
  });
  await page.goto("/");
  await page.getByTestId("conversation-group-101").click();
  await expect.poll(() => attempts).toBe(1);
  const badge = page.getByTestId("conversation-group-101").getByTestId("conversation-unread-badge");
  await expect(badge).toHaveText("3");
  await expect(page.getByTestId("message-1004")).toBeVisible({ timeout: 10000 });
  await expect(badge).toHaveText("4");
  initial.release();
  await expect.poll(() => attempts).toBe(2);
  await expect(badge).toHaveText("1");
  await page.screenshot({ path: testInfo.outputPath("new-unread-survives-old-ack.png") });
  following.release();
  await expect(badge).toHaveCount(0);
  expect(attempts).toBe(2);
});

test("READ-03 verified: hidden document does not mark read, visibility restoration does", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
  });
  const recorder = await setupDeterministicMocks(page);
  await page.goto("/");
  await page.getByTestId("conversation-group-101").click();
  await expect(page.getByTestId("message-1001")).toBeVisible();
  const badge = page.getByTestId("conversation-group-101").getByTestId("conversation-unread-badge");
  await expect(badge).toHaveText("3");
  expect(recorder.getRecordedReads()).toHaveLength(0);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(badge).toHaveCount(0);
  expect(recorder.getRecordedReads().filter(record => record.id === "101")).toHaveLength(1);
});

test("DATA-01 verified: same-second distinct messages from real polling are deduplicated across polls", async ({ page }) => {
  let polls = 0;
  await setupDeterministicMocks(page);
  await page.route("**/api/weibo/poll*", async route => {
    polls += 1;
    await route.fulfill({ json: { ok: true, upstream: SYNTHETIC_UPSTREAM_OK,
      accountId: "test-account", conversationKey: "group:101",
      newMessages: [{ id: "1004", time: 1700000999, content: "同秒甲" }, { id: "1005", time: 1700000999, content: "同秒乙" }],
    } });
  });
  await page.goto("/");
  await page.getByTestId("conversation-group-101").click();
  await expect(page.getByTestId("message-1004")).toBeVisible({ timeout: 10000 });
  await expect(page.getByTestId("message-1005")).toBeVisible();
  await expect.poll(() => polls, { timeout: 10000 }).toBeGreaterThanOrEqual(2);
  await expect(page.getByTestId("message-1004")).toHaveCount(1);
  await expect(page.getByTestId("message-1005")).toHaveCount(1);
});
