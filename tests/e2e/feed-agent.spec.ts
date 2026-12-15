import { expect, test, type Page } from "@playwright/test";
import type { FeedPost } from "../../src/types/feed";
import { SYNTHETIC_CONTACTS_RESPONSE, SYNTHETIC_MESSAGES_GROUP_101 } from "../fixtures/synthetic-data";
import { setupDeterministicMocks } from "./helpers/mock-network";

const accountId = "uid:101";
const special = { id: "special", title: "特别关注" };
const custom = { id: "801", title: "旅行笔记" };
const posts: FeedPost[] = ["海边书店", "山间客"].map((name, index) => ({
  id: String(80 - index), author: { id: String(42 + index), name, avatar: "" },
  url: "https://weibo.com/detail/" + (80 - index), createdAt: 1700000000000 - index * 1000,
  text: "不应自动提交的微博正文", longText: false, images: [], videos: [], likes: 0, comments: 0, reposts: 0,
}));

async function openFeed(page: Page) {
  await page.getByRole("button", { name: "关注动态", exact: true }).click();
  await expect(page.getByRole("article")).toHaveCount(2);
}

async function sendPrompt(page: Page) {
  const pending = page.waitForRequest(request => request.method() === "POST" && request.url().endsWith("/prompt"));
  await page.getByTestId("agent-send").click();
  return (await pending).postDataJSON();
}

test.beforeEach(async ({ page }) => {
  await setupDeterministicMocks(page, {
    contactsResponse: { ...SYNTHETIC_CONTACTS_RESPONSE, accountId },
    messagesMap: { "101": { ...SYNTHETIC_MESSAGES_GROUP_101, accountId } },
    pollResponseMap: { "101": { accountId, conversationKey: "group:101", newMessages: [] } },
  });
  await page.route("**/api/weibo/read*", route => route.fulfill({ json: { ok: true, accountId, conversationKey: "group:101" } }));
  await page.route("**/api/weibo/feed/groups?*", route => route.fulfill({ json: { ok: true, accountId, groups: [custom] } }));
  await page.route("**/api/weibo/feed?*", route => {
    const params = new URL(route.request().url()).searchParams;
    const group = [special, custom].find(item => item.id === params.get("group"));
    const uid = params.get("uid");
    return route.fulfill({ json: {
      ok: true, accountId, group, posts: uid ? posts.filter(item => item.author.id === uid) : posts, nextCursor: null,
    } });
  });

  // Intercept the full Agent boundary so no test posts the synthetic account to an adapter.
  await page.route("**/api/agent/**", route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const body = (data: object) => route.fulfill({ json: { ok: true, ...data } });
    if (path.endsWith("/agents")) return body({ agents: [{ id: "custom-fixture", name: "测试 Agent", available: true }] });
    if (path.endsWith("/cli")) return body({ command: "/opt/weibo-im", server: "http://127.0.0.1:43183" });
    if (path.endsWith("/sessions") && request.method() === "GET") return body({ sessions: [] });
    if (path.endsWith("/events")) return route.fulfill({ status: 204 });
    if (path.endsWith("/prompt")) return body({ turnId: "turn-1" });
    if (path.endsWith("/sessions") || path.endsWith("/sessions/feed-1")) {
      return body({ session: { id: "feed-1", agentId: "custom-fixture", conversationKey: null }, configOptions: [], busy: false });
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto("/");
  await expect(page.getByTestId("conversation-group-101")).toBeVisible();
});

test("chat and feed questions keep independent drafts and scopes", async ({ page }) => {
  await page.getByTestId("conversation-group-101").click();
  await page.getByTestId("agent-panel-toggle").click();
  const input = page.getByTestId("agent-composer-input");
  await expect(page.getByTestId("agent-scope")).toContainText("河湾读书群");
  await input.fill("只问群里的待办");
  await openFeed(page);
  await expect(input).toHaveValue("");
  await expect(page.getByTestId("agent-feed-scope")).toContainText("全部关注");
  await input.fill("只问微博讨论的话题");
  await page.getByRole("button", { name: "返回聊天" }).click();
  await expect(input).toHaveValue("只问群里的待办");
  await expect(page.getByTestId("agent-scope")).toContainText("河湾读书群");
  await openFeed(page);
  await expect(input).toHaveValue("只问微博讨论的话题");
});

test("the special feed shortcut only drafts a question and both delivery paths use the same scope", async ({ page }) => {
  let sent = 0;
  page.on("request", request => { if (request.method() === "POST" && request.url().includes("/api/agent/")) sent++; });
  await openFeed(page);
  await page.getByRole("button", { name: "特别关注", exact: true }).click();
  await page.getByTestId("feed-ask-agent").click();
  await expect(page.getByTestId("agent-feed-scope")).toContainText("特别关注");
  await page.getByRole("button", { name: "总结今天" }).click();
  const input = page.getByTestId("agent-composer-input");
  await expect(input).toHaveValue(/今天/);
  const text = await input.inputValue();
  await page.getByRole("button", { name: "全部关注", exact: true }).click();
  await expect(page.getByTestId("agent-feed-scope")).toContainText("特别关注");
  await page.getByTestId("agent-copy-prompt").click();
  const preview = page.getByTestId("agent-prompt-text");
  await expect(preview).toHaveValue(/feed --account uid:101 --group special --json/);
  await expect(preview).not.toHaveValue(/不应自动提交的微博正文|messages |contacts --filter/);
  await page.keyboard.press("Escape");
  expect(sent).toBe(0);
  expect(await sendPrompt(page)).toEqual({ text, feed: { accountId, groupId: special.id } });
});

test("asking on a profile targets only that author", async ({ page }) => {
  await openFeed(page);
  await page.getByRole("button", { name: "查看海边书店的微博" }).click();
  await expect(page.getByRole("article")).toHaveCount(1);
  await page.getByRole("button", { name: "问 Agent", exact: true }).click();
  await expect(page.getByTestId("agent-feed-scope")).toContainText("海边书店");
  const text = "这位博主最近一个月的看法有变化吗？";
  await page.getByTestId("agent-composer-input").fill(text);
  expect(await sendPrompt(page)).toEqual({ text, feed: { accountId, authorIds: ["42"] } });
});

test("narrow layouts keep the selected feed and Agent controls accessible", async ({ page }) => {
  await page.setViewportSize({ width: 840, height: 560 });
  await openFeed(page);
  await page.getByTestId("feed-ask-agent").click();
  const panel = page.getByTestId("agent-panel");
  await expect(panel).toBeVisible();
  await page.getByRole("button", { name: "特别关注", exact: true }).click();
  await expect(page.getByTestId("agent-feed-scope")).toContainText("特别关注");
  await page.getByRole("button", { name: "查找话题" }).click();
  await page.keyboard.type("AI");
  await expect(page.getByTestId("agent-composer-input")).toHaveValue(/「AI」/);
  const header = page.locator("header").filter({ has: page.getByTestId("feed-ask-agent") });
  for (const node of [panel, header]) expect(await node.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await expect(page.getByRole("button", { name: "我的分组" })).toBeInViewport();
  await expect(panel.getByTestId("agent-send")).toBeInViewport();
});

test("feed history excludes chats and other accounts, restoring the selected author's scope", async ({ page }) => {
  const base = { agentId: "custom-fixture", conversationKey: null, updatedAt: 1700000000 };
  const records = [
    { ...base, id: "feed-1", feed: { accountId, authorIds: ["43"] }, title: "昨天的观点" },
    { ...base, id: "chat", title: "私信问题" },
    { ...base, id: "other", feed: { accountId: "uid:202" }, title: "另一个账号的提问" },
  ];
  await page.route("**/api/agent/sessions", route => route.fulfill({ json: { ok: true, sessions: records } }));
  await openFeed(page);
  await page.getByTestId("feed-ask-agent").click();
  await page.getByTestId("agent-history-toggle").click();
  await page.getByTestId("agent-history").getByRole("button", { name: "全部", exact: true }).click();
  await expect(page.getByTestId("agent-session-list")).toContainText("昨天的观点");
  await expect(page.getByTestId("agent-session-list")).not.toContainText(/私信问题|另一个账号的提问/);
  await page.getByTestId("agent-session-feed-1").click();
  await expect(page.getByTestId("agent-feed-scope")).toContainText("山间客");
  await page.getByRole("button", { name: "特别关注", exact: true }).click();
  const text = "继续总结";
  await page.getByTestId("agent-composer-input").fill(text);
  expect(await sendPrompt(page)).toEqual({ text, feed: { accountId, authorIds: ["43"] } });
});

test("multiple authors replace the group and privacy mode hides their names without changing their IDs", async ({ page }) => {
  await openFeed(page);
  await page.getByRole("button", { name: "我的分组" }).click();
  await page.getByRole("menuitem", { name: custom.title }).click();
  await expect(page.getByRole("article")).toHaveCount(2);
  await page.getByTestId("feed-ask-agent").click();
  const picker = page.getByTestId("agent-feed-scope");
  await expect(picker).toContainText(custom.title);
  await picker.click();
  for (const post of posts) await page.getByRole("menuitemcheckbox", { name: post.author.name }).click();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "开启隐私模式" }).click();
  await picker.click();
  await expect(page.getByRole("menuitemcheckbox", { checked: true })).toHaveCount(2);
  await expect(page.locator("body")).not.toContainText(/海边书店|山间客|旅行笔记/);
  await page.keyboard.press("Escape");
  const text = "比较这两位博主最近一周的观点";
  await page.getByTestId("agent-composer-input").fill(text);
  await page.getByTestId("agent-copy-prompt").click();
  await expect(page.getByTestId("agent-prompt-text")).toHaveValue(/隐私模式/);
  await expect(page.getByTestId("agent-handoff-scope")).not.toContainText(/海边书店|山间客|旅行笔记/);
  await page.keyboard.press("Escape");
  expect(await sendPrompt(page)).toEqual({ text, feed: { accountId, authorIds: ["42", "43"] } });
});
