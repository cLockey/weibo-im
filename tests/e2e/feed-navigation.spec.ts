import { expect, test } from "@playwright/test";
import type { FeedPost } from "../../src/types/feed";
import { SYNTHETIC_ACCOUNT_ID as accountId, SYNTHETIC_CONTACTS_RESPONSE, SYNTHETIC_UPSTREAM_OK } from "../fixtures/synthetic-data";
import { setupDeterministicMocks } from "./helpers/mock-network";

function post(n: number): FeedPost {
  return {
    id: String(n), url: "https://weibo.com/detail/" + n, createdAt: 1700000000000 + n * 1000,
    author: { id: "42", name: "测试博主", avatar: "" },
    text: "动态第 " + n + " 条", longText: false, images: [], videos: [], reposts: 0, comments: 2, likes: 3,
  };
}

test("the feed is opt-in, sorted, paginates across a duplicate boundary and restores the scroll position", async ({ page }) => {
  await setupDeterministicMocks(page);
  const requests: (string | null)[] = [];
  await page.route(/\/api\/weibo\/feed\?/, route => {
    const cursor = new URL(route.request().url()).searchParams.get("cursor");
    requests.push(cursor);
    return route.fulfill({ json: {
      ok: true, accountId, posts: (cursor ? [4, 3, 2, 1] : [7, 8, 6, 5, 4]).map(post), nextCursor: cursor ? null : "4",
    } });
  });
  await page.goto("/");
  await expect(page.getByTestId("conversation-group-101")).toBeVisible();
  await expect(page.getByTestId("empty-conversation")).toBeVisible();
  expect(requests).toEqual([]);
  const toggle = page.getByRole("button", { name: "关注动态", exact: true });
  await toggle.click();
  const scroll = page.getByTestId("feed-scroll");
  const posts = page.getByRole("article");
  await expect(posts).toHaveCount(5);
  await expect(posts.first()).toContainText("动态第 8 条");
  await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(posts).toHaveCount(8);
  await expect(posts.last()).toContainText("动态第 1 条");
  expect(requests).toEqual([null, "4"]);
  const top = await scroll.evaluate(el => el.scrollTop);
  await toggle.click();
  await expect(page.getByTestId("empty-conversation")).toBeVisible();
  await toggle.click();
  await expect(scroll).toBeVisible();
  expect(await scroll.evaluate(el => el.scrollTop)).toBe(top);

  await scroll.evaluate(el => { el.scrollTop = 0; });
  const box = await scroll.boundingBox();
  const x = box!.x + 42;
  const y = box!.y + 10;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + 88, { steps: 6 });
  await expect(page.getByText("松开刷新")).toBeVisible();
  await page.mouse.up();
  await expect(posts).toHaveCount(5);
  expect(requests).toEqual([null, "4", null]);
});

test("checking while viewing a profile leaves the main timeline in place until explicit refresh", async ({ page }) => {
  await page.clock.install();
  await setupDeterministicMocks(page);
  let latest = 8;
  await page.route(/\/api\/weibo\/feed\?/, route => {
    const author = new URL(route.request().url()).searchParams.has("uid");
    const posts = author ? [post(2)] : [latest, 7, 6, 5, 4, 3].map(post);
    return route.fulfill({ json: { ok: true, accountId, posts, nextCursor: null } });
  });
  await page.goto("/");
  await expect(page.getByTestId("conversation-group-101")).toBeVisible();
  await page.getByRole("button", { name: "关注动态", exact: true }).click();
  await page.getByRole("article").last().getByRole("button", { name: "查看测试博主的微博" }).click();
  await expect(page.getByRole("article")).toContainText("动态第 2 条");
  latest = 9;
  await page.clock.fastForward(95_000);
  await expect(page.getByTestId("feed-unread")).toBeVisible();
  await page.getByRole("button", { name: "返回关注动态" }).click();
  await expect(page.getByRole("article").first()).toContainText("动态第 8 条");
  await page.getByRole("button", { name: "有新微博" }).click();
  await expect(page.getByRole("article").first()).toContainText("动态第 9 条");
  await expect(page.getByTestId("feed-unread")).toHaveCount(0);
});

test("background updates show a sticky badge without replacing posts, also when refresh fails", async ({ page }) => {
  await page.clock.install();
  await setupDeterministicMocks(page);
  let latest = 1;
  let fail = false;
  await page.route(/\/api\/weibo\/feed\?/, route => fail ? route.fulfill({ status: 502 }) :
    route.fulfill({ json: { ok: true, accountId, posts: [post(latest)], nextCursor: null } }));
  await page.goto("/");
  await expect(page.getByTestId("conversation-group-101")).toBeVisible();
  const toggle = page.getByRole("button", { name: "关注动态", exact: true });
  await toggle.click();
  await expect(page.getByRole("article")).toContainText("动态第 1 条");
  latest = 2;
  await page.clock.fastForward(95_000);
  const dot = page.getByTestId("feed-unread");
  await expect(dot).toBeVisible();
  await expect(page.getByRole("article")).toContainText("动态第 1 条");
  fail = true;
  await page.getByRole("button", { name: "有新微博" }).click();
  await expect(page.getByRole("region", { name: "关注动态" }).getByRole("alert")).toContainText("请稍后重试");
  await expect(dot).toBeVisible();
  await expect(page.getByRole("article")).toContainText("动态第 1 条");
  fail = false;
  await page.getByRole("button", { name: "重试", exact: true }).click();
  await expect(page.getByRole("article")).toContainText("动态第 2 条");
  await expect(dot).toHaveCount(0);
  await toggle.click();
  latest = 3;
  await page.clock.fastForward(95_000);
  await expect(dot).toBeVisible();
  await page.clock.fastForward(95_000);
  await expect(dot).toBeVisible();
  await toggle.click();
  await expect(page.getByRole("article")).toContainText("动态第 3 条");
  await expect(dot).toHaveCount(0);
});

test("a chat behind the feed retains its draft and does not acknowledge new messages", async ({ page }) => {
  await page.clock.install();
  const { getRecordedReads } = await setupDeterministicMocks(page, {
    pollResponseMap: { "101": { ok: true, accountId, conversationKey: "group:101", upstream: SYNTHETIC_UPSTREAM_OK,
      newMessages: [{ id: "1004", mid: "1004", sender_id: "9001", time: 1700000200, text: "后台收到的消息", isSelf: false }] } },
  });
  await page.route(/\/api\/weibo\/feed\?/, route => route.fulfill({ json: { ok: true, accountId, posts: [], nextCursor: null } }));
  await page.goto("/");
  const group = page.getByTestId("conversation-group-101");
  await group.click();
  await expect.poll(() => getRecordedReads().length).toBe(1);
  const editor = page.getByRole("textbox", { name: "消息内容" });
  await editor.fill("暂不发送");
  await page.getByRole("button", { name: "关注动态", exact: true }).click();
  await expect(page.getByText("暂时没有关注动态")).toBeVisible();
  await expect(editor).toBeHidden();
  await page.clock.fastForward(4500);
  await expect(group).toContainText("后台收到的消息");
  expect(getRecordedReads()).toHaveLength(1);
  await group.click();
  await expect(page.getByTestId("message-pane")).toBeVisible();
  await expect(editor).toHaveText("暂不发送");
  await expect.poll(() => getRecordedReads().length).toBe(2);
});

test("an account change drops the feed and cancels outstanding work", async ({ page }) => {
  await page.clock.install();
  await setupDeterministicMocks(page);
  let current = accountId;
  await page.route("**/api/weibo/contacts*", route => route.fulfill({
    json: { ...SYNTHETIC_CONTACTS_RESPONSE, accountId: current },
  }));
  await page.route(/\/api\/weibo\/feed\?/, route => {
    const id = new URL(route.request().url()).searchParams.get("accountId");
    return route.fulfill({ json: { ok: true, accountId: id, posts: [post(id === accountId ? 100 : 2)], nextCursor: null } });
  });
  await page.goto("/");
  await expect(page.getByTestId("conversation-group-101")).toBeVisible();
  const toggle = page.getByRole("button", { name: "关注动态", exact: true });
  await toggle.click();
  await expect(page.getByRole("article")).toContainText("动态第 100 条");
  current = "another-account";
  await page.clock.fastForward(12_500);
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator("body")).not.toContainText("动态第 100 条");
  await toggle.click();
  await expect(page.getByRole("article")).toContainText("动态第 2 条");
  await expect(page.getByTestId("feed-unread")).toHaveCount(0);
});
