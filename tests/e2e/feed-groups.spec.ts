import { expect, test, type Page } from "@playwright/test";
import type { FeedPost } from "../../src/types/feed";
import { SYNTHETIC_ACCOUNT_ID as accountId, SYNTHETIC_CONTACTS_RESPONSE } from "../fixtures/synthetic-data";
import { setupDeterministicMocks } from "./helpers/mock-network";

const special = { id: "special", title: "特别关注" };
const custom = { id: "123", title: "旅行" };
const timeline = /\/api\/weibo\/feed\?/;

function post(id: number, text: string): FeedPost {
  return {
    id: String(id), text, createdAt: 1700000000000 + id * 1000, url: "https://weibo.com/detail/" + id,
    author: { id: "42", name: "小舟", avatar: "" }, longText: false,
    images: [], videos: [], comments: 0, likes: 0, reposts: 0,
  };
}

async function openFeed(page: Page) {
  await page.goto("/");
  await expect(page.getByTestId("conversation-group-101")).toBeVisible();
  await page.getByRole("button", { name: "关注动态", exact: true }).click();
}

test.beforeEach(async ({ page }) => {
  await setupDeterministicMocks(page);
  await page.route("**/api/weibo/feed/groups?*", route =>
    route.fulfill({ json: { ok: true, accountId, groups: [custom] } }));
});

test("special follows use an independent cursor even after an empty page and ignore late replies", async ({ page }) => {
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  let delayed: "idle" | "waiting" | "done" = "idle";
  await page.route(timeline, async route => {
    const params = new URL(route.request().url()).searchParams;
    if (!params.has("group")) {
      return route.fulfill({ json: { ok: true, accountId, posts: [post(80, "普通微博")], nextCursor: "80" } });
    }
    if (params.get("group") !== special.id) return route.fulfill({ status: 400 });
    const cursor = params.get("cursor");
    if (cursor === "11") {
      delayed = "waiting";
      await gate;
    }
    const posts = cursor === "12" ? [post(11, "分组微博")] : cursor ? [post(10, "迟到的微博")] : [];
    const nextCursor = cursor === "12" ? "11" : cursor ? null : "12";
    await route.fulfill({ json: { ok: true, accountId, group: special, posts, nextCursor } });
    if (cursor === "11") delayed = "done";
  });
  await openFeed(page);
  const article = page.getByRole("article");
  const more = page.getByRole("button", { name: "加载更多微博" });
  await expect(article).toContainText("普通微博");
  await page.getByRole("button", { name: "特别关注", exact: true }).click();
  await expect(article).toHaveCount(0);
  await more.click();
  await expect(article).toContainText("分组微博");
  await more.click();
  await expect.poll(() => delayed).toBe("waiting");
  await page.getByRole("button", { name: "全部关注", exact: true }).click();
  await expect(article).toContainText("普通微博");
  release();
  await expect.poll(() => delayed).toBe("done");
  await expect(more).toBeEnabled();
  await expect(article).toHaveCount(1);
  await expect(article).toContainText("普通微博");
});

test("the saved special feed checks only its own updates even when the all-feed marker is newer", async ({ page }) => {
  await page.clock.install();
  let latest = 10;
  const groups: (string | null)[] = [];
  await page.route(timeline, route => {
    const id = new URL(route.request().url()).searchParams.get("group");
    groups.push(id);
    const result = id === special.id
      ? { group: special, posts: [post(latest, "特别微博 " + latest)] }
      : { posts: [post(90, "普通微博")] };
    return route.fulfill({ json: { ok: true, accountId, ...result, nextCursor: null } });
  });
  await openFeed(page);
  const article = page.getByRole("article");
  const tab = page.getByRole("button", { name: "特别关注", exact: true });
  await expect(article).toContainText("普通微博");
  await tab.click();
  await expect(article).toContainText("特别微博 10");
  groups.length = 0;
  await openFeed(page);
  await expect(tab).toHaveAttribute("aria-pressed", "true");
  await expect(article).toContainText("特别微博 10");
  latest++;
  await page.clock.fastForward(95_000);
  await expect(page.getByTestId("feed-unread")).toBeVisible();
  await expect(article).toContainText("特别微博 10");
  await page.getByRole("button", { name: "有新微博" }).click();
  await expect(article).toContainText("特别微博 11");
  await expect(page.getByTestId("feed-unread")).toHaveCount(0);
  expect(new Set(groups)).toEqual(new Set([special.id]));
});

test("an unavailable group never falls back to all follows and can be retried", async ({ page }) => {
  const requests: (string | null)[] = [];
  await page.route(timeline, route => {
    const id = new URL(route.request().url()).searchParams.get("group");
    requests.push(id);
    if (!id) return route.fulfill({ json: { ok: true, accountId, posts: [post(80, "普通微博")], nextCursor: null } });
    if (requests.length === 2) return route.fulfill({ status: 404 });
    return route.fulfill({ json: { ok: true, accountId, group: special, posts: [], nextCursor: null } });
  });
  await openFeed(page);
  await expect(page.getByRole("article")).toContainText("普通微博");
  await page.getByRole("button", { name: "特别关注", exact: true }).click();
  const alert = page.getByRole("alert").filter({ hasText: "微博未返回特别关注分组" });
  await expect(alert).toBeVisible();
  await expect(page.getByRole("article")).toHaveCount(0);
  await alert.getByRole("button", { name: "重试" }).click();
  await expect(page.getByText("特别关注暂无动态")).toBeVisible();
  await page.getByRole("button", { name: "全部关注", exact: true }).click();
  await expect(page.getByRole("article")).toContainText("普通微博");
  expect(requests).toEqual([null, special.id, special.id, null]);
});

test("each account restores its own selection without briefly showing the last account's group", async ({ page }) => {
  let current = accountId;
  const requests: [string | null, string | null][] = [];
  await page.route("**/api/weibo/contacts*", route => route.fulfill({
    json: { ...SYNTHETIC_CONTACTS_RESPONSE, accountId: current },
  }));
  await page.route(timeline, route => {
    const params = new URL(route.request().url()).searchParams;
    const account = params.get("accountId");
    const group = params.get("group") === custom.id ? custom : undefined;
    requests.push([account, params.get("group")]);
    return route.fulfill({ json: {
      ok: true, accountId: account, group, posts: [post(20, group ? "分组微博" : "全部微博")], nextCursor: null,
    } });
  });
  await openFeed(page);
  const article = page.getByRole("article");
  await expect(article).toContainText("全部微博");
  await page.getByRole("button", { name: "我的分组" }).click();
  await page.getByRole("menuitem", { name: custom.title }).click();
  await expect(article).toContainText("分组微博");
  requests.length = 0;
  current = "second-account";
  await openFeed(page);
  await expect(article).toContainText("全部微博");
  await expect(page.locator("body")).not.toContainText(custom.title);
  expect(requests).toEqual([[current, null]]);
  current = accountId;
  await openFeed(page);
  await expect(article).toContainText("分组微博");
  await expect(page.getByRole("button", { name: "我的分组" })).toContainText(custom.title);
});

test("custom groups survive author navigation and hide their names in privacy mode", async ({ page }) => {
  await page.route(timeline, route => {
    const params = new URL(route.request().url()).searchParams;
    const id = params.get("group");
    const uid = params.get("uid");
    if (uid && id) return route.fulfill({ status: 400 });
    const result = id === custom.id
      ? { group: custom, posts: [post(15, "沿河漫步")] }
      : { posts: [uid === "42" ? post(17, "博主主页内容") : post(90, "普通微博")] };
    return route.fulfill({ json: { ok: true, accountId, ...result, nextCursor: null } });
  });
  await openFeed(page);
  const menu = page.getByRole("button", { name: "我的分组", exact: true });
  const article = page.getByRole("article");
  await menu.click();
  await page.getByRole("menuitem", { name: custom.title }).click();
  await expect(article).toContainText("沿河漫步");
  await article.getByRole("button", { name: "查看小舟的微博" }).click();
  await expect(article).toContainText("博主主页内容");
  await expect(menu).toBeHidden();
  await page.getByRole("button", { name: "返回关注动态" }).click();
  await expect(article).toContainText("沿河漫步");
  await expect(menu).toContainText(custom.title);
  await page.getByRole("button", { name: "开启隐私模式" }).click();
  await expect(page.locator("body")).not.toContainText(custom.title);
  await menu.click();
  await expect(page.getByRole("menuitem").first()).toBeVisible();
  await expect(page.locator("body")).not.toContainText(custom.title);
});
