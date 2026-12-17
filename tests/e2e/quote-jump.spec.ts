import { expect, test, type Page } from "@playwright/test";
import { setupDeterministicMocks } from "./helpers/mock-network";
import { SYNTHETIC_ACCOUNT_ID, SYNTHETIC_CONTACTS_RESPONSE } from "../fixtures/synthetic-data";

const msg = (id: number, text: string, sender = "Alex") => ({
  id: String(id), text, content: text, sender_screen_name: sender, time: 1700000000 + id,
});
const reply = { ...msg(501, "reply"), quote: { id: "80", text: "original", sender: "" } };
const envelope = { accountId: SYNTHETIC_ACCOUNT_ID, conversationKey: "group:101" };

async function timeline(page: Page, target = msg(80, "original")) {
  await page.route("**/api/weibo/timeline?*", route => {
    const params = new URL(route.request().url()).searchParams;
    const direction = params.get("direction");
    const anchor = Number(params.get("messageId"));
    const start = direction === "newer" ? anchor : anchor - 24;
    const end = direction === "older" ? anchor : anchor + 24;
    const messages = Array.from({ length: end - start + 1 }, (_, i) =>
      start + i === 80 ? target : msg(start + i, "neighbor " + (start + i)));
    return route.fulfill({ json: { ...envelope, ok: true, page: {
      messages, older: String(start), newer: String(end),
    } } });
  });
}

for (const recovered of [false, true]) {
  test(`filtered summary target when history ${recovered ? "recovers a full row" : "still has only a summary"}`, async ({ page }) => {
    const summary = { ...msg(80, "original"), summaryOnly: true };
    const contacts = SYNTHETIC_CONTACTS_RESPONSE.contacts.map(contact => ({
      ...contact, bannerFilter: { enabled: true, keys: ["known:receipt"] },
    }));
    await setupDeterministicMocks(page, {
      contactsResponse: { ...SYNTHETIC_CONTACTS_RESPONSE, contacts },
      messagesMap: { "101": { ...envelope, messages: [summary, reply], hasMore: false, nextCursor: null } },
    });
    await timeline(page);
    const probes: string[] = [];
    await page.route("**/api/weibo/quote-record?*", route => {
      const params = new URL(route.request().url()).searchParams;
      probes.push(params.get("messageId") + ":" + params.get("upstream"));
      const target = params.get("upstream") === "true" && recovered ? msg(80, "original") : summary;
      return route.fulfill({ json: { ok: true, ...envelope, messages: [target] } });
    });
    await page.goto("/");
    await page.getByTestId("conversation-group-101").click();
    const bubble = page.getByTestId("message-501");
    await expect(page.getByTestId("message-80")).toHaveCount(0);
    await bubble.getByRole("button", { name: "original" }).click();
    if (recovered) {
      await expect(page.getByTestId("message-80").locator('[data-slot="message-bubble"]')).toHaveClass(/ring-highlight/);
      await expect(page.getByTestId("message-80")).toBeInViewport();
    } else {
      await expect(bubble.getByText("无法定位原消息")).toBeVisible();
      await expect(page.getByTestId("message-80")).toHaveCount(0);
    }
    expect(probes).toEqual(["80:false", "80:true"]);
  });
}

test("one quote scroll keeps the original anchor through two short pages", async ({ page }) => {
  await setupDeterministicMocks(page, { messagesMap: { "101": {
    ...envelope, messages: [reply], hasMore: false, nextCursor: null,
  } } });
  await timeline(page);
  await page.route("**/api/weibo/quote-record?*", route => route.fulfill({ json: {
    ...envelope, ok: true, messages: [msg(80, "original")],
  } }));
  await page.route("**/api/weibo/timeline?*", route => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get("direction") !== "older") return route.fallback();
    const cursor = Number(params.get("messageId"));
    const first = cursor === 56 ? 55 : 47;
    return route.fulfill({ json: { ...envelope, ok: true, page: {
      messages: Array.from({ length: cursor - first + 1 }, (_, i) => msg(first + i, "neighbor " + (first + i), "Other")),
      older: first === 55 ? "55" : null, newer: String(cursor),
    } } });
  });
  await page.goto("/");
  await page.getByTestId("conversation-group-101").click();
  await page.getByTestId("message-501").getByRole("button", { name: "original" }).click();
  await expect(page.getByTestId("message-80")).toBeInViewport();
  const before = await page.getByRole("log").evaluate(el => {
    el.scrollTop = 0;
    const y = el.querySelector('[data-testid="message-56"]')!.getBoundingClientRect().top;
    el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -240 }));
    return y;
  });
  await expect(page.getByTestId("message-47")).toBeAttached();
  expect(Math.abs((await page.getByTestId("message-56").boundingBox())!.y - before)).toBeLessThan(2);
});

test("automatic older pages after a quote retain the reader on failure and retry the same cursor", async ({ page }) => {
  await setupDeterministicMocks(page, { messagesMap: { "101": {
    ...envelope, messages: [reply], hasMore: false, nextCursor: null,
  } } });
  await timeline(page);
  const calls: string[] = [];
  await page.route("**/api/weibo/quote-record?*", route => route.fulfill({ json: {
    ...envelope, ok: true, messages: [msg(80, "original")],
  } }));
  await page.route("**/api/weibo/timeline?*", route => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get("direction") !== "older") return route.fallback();
    calls.push(params.get("messageId")!);
    if (calls.length === 1) return route.fulfill({ status: 503, json: { ok: false } });
    return route.fallback();
  });
  await page.goto("/");
  await page.getByTestId("conversation-group-101").click();
  await page.getByTestId("message-501").getByRole("button", { name: "original" }).click();
  await expect(page.getByTestId("message-80")).toBeInViewport();
  const up = () => page.getByRole("log").evaluate(el => {
    el.scrollTop = 0;
    el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -200 }));
  });
  await up();
  const retry = page.getByRole("button", { name: "重试", exact: true });
  await expect(retry).toBeVisible();
  await up();
  await expect(page.getByTestId("message-56")).toBeInViewport();
  expect(calls).toEqual(["56"]);
  await retry.click();
  await expect(page.getByTestId("message-55")).toBeAttached();
  expect(calls).toEqual(["56", "56"]);
  await expect(retry).toHaveCount(0);
  await page.getByRole("button", { name: "返回引用处" }).click();
  await expect(page.getByTestId("message-501")).toBeInViewport();
});

test("a protocol reference loads the exact source past identical messages and scrolls it into view", async ({ page }) => {
  const messages = Array.from({ length: 245 }, (_, index) => msg(200 + index, "filler"));
  await setupDeterministicMocks(page, {
    messagesMap: { "101": { ...envelope, messages: [...messages, msg(490, "original"), reply], hasMore: true, nextCursor: "200" } },
    historyMessagesMap: { "101": { ...envelope, messages: [msg(80, "original")], hasMore: false, nextCursor: "80" } },
  });
  await timeline(page);
  await page.route("**/api/weibo/quote-record?*", route => {
    const params = new URL(route.request().url()).searchParams;
    const found = params.get("messageId") === "80" && params.get("upstream") === "true";
    return route.fulfill({ json: { ok: true, ...envelope, messages: found ? [msg(80, "original")] : [] } });
  });
  await page.goto("/");
  await page.getByTestId("conversation-group-101").click();
  await page.getByTestId("message-501").getByRole("button", { name: "original" }).click();
  const target = page.getByTestId("message-80");
  await expect(target).toBeInViewport();
  await expect(target.locator('[data-slot="message-bubble"]')).toHaveClass(/ring-highlight/);
  await expect(page.getByTestId("message-79")).toBeInViewport();
  await expect(page.getByTestId("message-81")).toBeInViewport();
  await expect(page.getByTestId("message-501")).toHaveCount(0);
  await page.getByRole("button", { name: "回到最新" }).click();
  await expect(page.getByTestId("message-501")).toBeInViewport();
  await page.getByTestId("message-490").evaluate(row => { row.style.paddingTop = "180px"; });
  await expect.poll(() => page.getByRole("log").evaluate(e => e.scrollHeight - e.scrollTop - e.clientHeight)).toBeLessThan(2);
  await expect(page.getByTestId("message-80")).toHaveCount(0);
});

test("an unresolved excerpt does not auto-select a local match", async ({ page }) => {
  const unlinked = { ...reply, quote: { text: "original", sender: "Alex" } };
  await setupDeterministicMocks(page, { messagesMap: { "101": {
    ...envelope, messages: [msg(80, "original", "Bob"), msg(92, "original", "Alex"), unlinked],
    hasMore: false, nextCursor: null,
  } } });
  const probes: string[] = [];
  await page.route("**/api/weibo/quote-record?*", route => {
    const params = new URL(route.request().url()).searchParams;
    probes.push(params.get("messageId") + ":" + params.get("upstream"));
    return route.fulfill({ json: { ok: true, ...envelope, messages: [msg(92, "original", "Alex"), unlinked] } });
  });
  await page.goto("/");
  await page.getByTestId("conversation-group-101").click();
  await expect(page.getByTestId("message-92")).toBeInViewport();
  await page.getByTestId("message-501").getByRole("button", { name: /original/ }).click();
  await expect(page.getByText("无法定位原消息")).toBeVisible();
  expect(probes).toEqual(["501:false", "501:true"]);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator('[data-slot="message-bubble"].ring-highlight')).toHaveCount(0);
});

test("missing relation can be recovered after a retry and a cancelled request cannot jump", async ({ page }) => {
  const old = { ...reply, quote: { text: "original", sender: "" } };
  await setupDeterministicMocks(page, { messagesMap: { "101": { ...envelope,
    messages: [msg(80, "original"), msg(92, "original"), old], hasMore: false, nextCursor: null } } });
  let attempt = 0;
  let resume!: () => void;
  const delayed = new Promise<void>(resolve => { resume = resolve; });
  await page.route("**/api/weibo/quote-record?*", async route => {
    const params = new URL(route.request().url()).searchParams;
    expect(params.get("messageId")).toBe("501");
    if (params.get("upstream") === "false") {
      return route.fulfill({ json: { ...envelope, ok: true, messages: [old] } });
    }
    attempt++;
    if (attempt === 1) await delayed;
    if (attempt === 2) return route.fulfill({ status: 503, json: { error: { message: "temporary" } } });
    return route.fulfill({ json: { ...envelope, ok: true, messages: [reply] } });
  });
  await page.goto("/");
  await page.getByTestId("conversation-group-101").click();
  const bubble = page.getByTestId("message-501");
  const button = bubble.getByRole("button", { name: "original" });
  await button.click();
  await expect(bubble.getByText("正在查找更早的聊天记录…")).toBeVisible();
  await bubble.getByRole("button", { name: "取消", exact: true }).click();
  resume();
  await expect(page.locator(".ring-highlight")).toHaveCount(0);
  await button.click();
  await expect(bubble.getByText("聊天记录加载失败")).toBeVisible();
  await bubble.getByRole("button", { name: "重试" }).click();
  await expect(page.getByTestId("message-80").locator('[data-slot="message-bubble"]')).toHaveClass(/ring-highlight/);
  await expect(page.getByTestId("message-92").locator('[data-slot="message-bubble"]')).not.toHaveClass(/ring-highlight/);
});

test("a unique long excerpt jumps once without making the inferred relationship permanent", async ({ page }) => {
  const text = "The mountain railway reopens next Thursday";
  const parent = msg(80, text);
  const old = { ...reply, quote: { sender: "Alex", text } };
  const messages = Array.from({ length: 240 }, (_, i) => msg(200 + i, "filler"));
  await setupDeterministicMocks(page, { messagesMap: { "101": {
    ...envelope, messages: [...messages, old], hasMore: false, nextCursor: null,
  } } });
  await timeline(page, parent);
  let lookups = 0;
  await page.route("**/api/weibo/quote-record?*", route => {
    const params = new URL(route.request().url()).searchParams;
    expect(params.get("messageId")).toBe("501");
    expect(params.get("resolveReply")).toBe("true");
    const unique = params.get("upstream") === "true" && ++lookups === 1;
    return route.fulfill({ json: { ...envelope, ok: true, messages: [old, parent],
      ...(unique ? { inferredSourceId: parent.id } : {}) } });
  });
  await page.goto("/");
  await page.getByTestId("conversation-group-101").click();
  const button = page.getByTestId("message-501").getByRole("button", { name: /mountain railway/ });
  const previousTop = (await page.getByTestId("message-501").boundingBox())!.y;
  await button.click();
  const target = page.getByTestId("message-80");
  await expect(target).toBeInViewport();
  await expect(target.locator('[data-slot="message-bubble"]')).toHaveClass(/ring-highlight/);
  await expect(page.getByTestId("message-79")).toBeVisible();
  await expect(page.getByTestId("message-81")).toBeVisible();
  await expect(page.getByTestId("message-200")).toHaveCount(0);
  await page.getByRole("log").evaluate(el => {
    el.scrollTop = 0;
    el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -240 }));
  });
  await expect(page.getByTestId("message-55")).toBeVisible();
  await page.getByTestId("load-newer").click();
  await expect(page.getByTestId("message-105")).toBeVisible();
  await page.getByRole("button", { name: "返回引用处" }).click();
  await expect(button).toBeInViewport();
  await page.getByTestId("message-439").evaluate(row => { row.style.paddingTop = "110px"; });
  await expect.poll(async () => Math.abs((await page.getByTestId("message-501").boundingBox())!.y - previousTop)).toBeLessThan(3);
  await button.click();
  await expect(page.getByText("无法定位原消息")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(lookups).toBe(2);
});

test("an unattributed quote jumps to a distant loaded parent while conversation search stays open", async ({ page }) => {
  const text = "The wooden bridge reopened after the winter floods and the path now reaches the abandoned railway station.";
  const parent = { ...msg(80, text), time: reply.time - 15 * 86400, from_uid: 45 };
  const old = { ...reply, from_uid: 45, quote: { sender: "", text } };
  const messages = Array.from({ length: 1020 }, (_, i) => msg(100 + i, "filler"));
  const recent = { ...old, id: "1201", time: old.time + 1020 };
  await setupDeterministicMocks(page, { messagesMap: { "101": {
    ...envelope, messages: [parent, ...messages, recent], hasMore: false, nextCursor: null,
  } } });
  await page.route("**/api/weibo/quote-record?*", route => {
    const remote = new URL(route.request().url()).searchParams.get("upstream") === "true";
    return route.fulfill({ json: { ...envelope, ok: true, messages: [recent, parent],
      ...(remote ? { inferredSourceId: parent.id } : {}) } });
  });
  await page.goto("/");
  await page.getByTestId("conversation-group-101").click();
  await page.getByRole("button", { name: "搜索本会话消息", exact: true }).click();
  const search = page.getByRole("textbox", { name: "搜索本会话消息", exact: true });
  await search.fill("wooden bridge");
  await expect(page.getByTestId("message-search-count")).toContainText("1 条匹配");
  await page.getByTestId("message-1201").getByRole("button", { name: /wooden bridge/ }).click();
  const target = page.getByTestId("message-80");
  await expect(target).toBeInViewport();
  await expect(target.locator('[data-slot="message-bubble"]')).toHaveClass(/ring-highlight/);
  await expect(search).toHaveValue("wooden bridge");
});

test("a quote inside a visited interval returns through each reading position", async ({ page }) => {
  const middle = { ...msg(80, "original"), quote: { id: "78", sender: "Alex", text: "neighbor 78" } };
  await setupDeterministicMocks(page, { messagesMap: { "101": {
    ...envelope, messages: [msg(490, "latest"), reply], hasMore: true, nextCursor: "490",
  } } });
  await page.route("**/api/weibo/quote-record?*", route =>
    route.fulfill({ json: { ...envelope, ok: true, messages: [middle] } }));
  await timeline(page, middle);
  await page.goto("/");
  await page.getByTestId("conversation-group-101").click();
  await page.getByTestId("message-501").getByRole("button", { name: "original" }).click();
  await page.getByTestId("message-80").getByRole("button", { name: /neighbor 78/ }).click();
  await expect(page.getByTestId("message-78").locator('[data-slot="message-bubble"]')).toHaveClass(/ring-highlight/);
  const back = page.getByRole("button", { name: "返回引用处" });
  await back.click();
  await expect(page.getByTestId("message-80")).toBeInViewport();
  await back.click();
  await expect(page.getByTestId("message-501")).toBeInViewport();
  await expect(back).toHaveCount(0);
});
