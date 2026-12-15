import { expect, test } from "@playwright/test";
import { SYNTHETIC_MESSAGES_DM_303, SYNTHETIC_MESSAGES_GROUP_101 } from "../fixtures/synthetic-data";
import { setupDeterministicMocks } from "./helpers/mock-network";

const first = { id: "101", sender: "远山", text: "@阿遥 周六一起看展吗？" };
const second = { id: "201", sender: "溪水", text: "@阿澈 我订了上午的票", parent: first };
const third = { id: "301", sender: "青草", text: "@阿然 在哪里碰面？", parent: second };
const message = (id: string, text: string, sender = "群成员") => ({
  id, text, content: text, sender_screen_name: sender, time: 1700000000 + Number(id),
});
const reply = { ...message("401", "东门见"), quote: third };
const group = { ...SYNTHETIC_MESSAGES_GROUP_101, hasMore: false, nextCursor: null };

test("group previews expand nearest first and keep every excerpt readable without identities in privacy mode", async ({ page }) => {
  await page.setViewportSize({ width: 840, height: 600 });
  const token = "A".repeat(160);
  const quote = { ...third, parent: { ...second, text: second.text + "\n" + token } };
  await setupDeterministicMocks(page, { messagesMap: {
    "101": { ...group, messages: [{ ...message("401", "东门见 https://example.test/" + token), quote }] },
  } });
  const probes: string[] = [];
  await page.route("**/api/weibo/quote-record?*", route => {
    probes.push(route.request().url());
    return route.fulfill({ status: 404 });
  });
  await page.goto("/");
  await page.getByTestId("conversation-group-101").click();
  const row = page.getByTestId("message-401");
  const previews = row.getByTitle("定位原消息");
  const expand = row.getByRole("button", { name: "展开 3 条引用" });
  await expect(row.locator('[data-slot="message-bubble"]')).toContainText("东门见");
  await expect(previews).toHaveCount(1);
  await expect(previews).toContainText(third.text);
  await expand.click();
  await expect(previews).toHaveText([/青草.*@阿然/, /溪水.*@阿澈/, /远山.*@阿遥/]);
  await expect(previews.nth(1)).toContainText(token);
  expect(await previews.nth(1).evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  expect(await page.getByRole("log").evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await row.getByRole("button", { name: "收起引用" }).click();
  await expect(previews).toHaveCount(1);
  await page.getByRole("button", { name: "开启隐私模式" }).click();
  await expect(previews).toContainText("在哪里碰面？");
  await expand.click();
  await expect(previews).toHaveText([/在哪里碰面？/, /我订了上午的票/, /周六一起看展吗？/]);
  const names = /青草|溪水|远山|阿然|阿澈|阿遥/;
  await expect(row).not.toContainText(names);
  for (const preview of await previews.all()) await expect(preview).not.toHaveAccessibleName(names);
  expect(await row.locator("[title]").evaluateAll(nodes => nodes.map(node => node.getAttribute("title")).join(" "))).not.toMatch(names);
  expect(probes).toEqual([]);
});

test("selecting an older quote bypasses identical text and returns directly to the reply", async ({ page }) => {
  const messages = [
    message(first.id, first.text, first.sender),
    ...Array.from({ length: 40 }, (_, i) => message(String(110 + i), "其他消息")),
    message("160", first.text, first.sender),
    { ...message(second.id, second.text, second.sender), quote: first },
    { ...message(third.id, third.text, third.sender), quote: second },
    reply,
  ];
  await setupDeterministicMocks(page, { messagesMap: { "101": { ...group, messages } } });
  await page.goto("/");
  await page.getByTestId("conversation-group-101").click();
  const row = page.getByTestId("message-401");
  await row.getByRole("button", { name: "展开 3 条引用" }).click();
  await row.getByRole("button", { name: /周六一起看展吗/ }).click();
  const target = page.getByTestId("message-101");
  await expect(target).toBeInViewport();
  await expect(target.locator('[data-slot="message-bubble"]')).toHaveClass(/ring-highlight/);
  const back = page.getByRole("button", { name: "返回引用处" });
  await back.click();
  await expect(row).toBeInViewport();
  await expect(back).toHaveCount(0);
});

test("a DM excerpt without an ID and the reply draft still show the text in privacy mode", async ({ page }) => {
  const dm = { ...message("3001", "@阿岚 东门见", "小竹"), quote: { sender: "青石", text: "几点碰面？" } };
  await setupDeterministicMocks(page, { messagesMap: {
    "303": { ...SYNTHETIC_MESSAGES_DM_303, messages: [dm] },
  } });
  await page.goto("/");
  await page.getByRole("button", { name: "开启隐私模式" }).click();
  await page.getByTestId("conversation-dm-303").click();
  const row = page.getByTestId("message-3001");
  await expect(row).toContainText("几点碰面？");
  await expect(row).not.toContainText("青石");
  await row.hover();
  await row.getByRole("button", { name: "引用回复" }).click();
  const draft = page.getByRole("form", { name: "撰写消息" });
  await expect(draft).toContainText("东门见");
  await expect(draft).not.toContainText(/小竹|阿岚/);
  await expect(draft.getByTitle(/小竹|阿岚/)).toHaveCount(0);
  await expect(draft.getByRole("textbox", { name: "消息内容" })).toBeEmpty();
  await page.getByRole("button", { name: "关闭隐私模式" }).click();
  await expect(draft).toContainText(dm.text);
  await expect(row).toContainText("青石");
});

test("a clipped single quote opens in place without looking up the source", async ({ page }) => {
  const quote = { text: "第一行\n第二行\n第三行\n第四行", sender: "青石" };
  await setupDeterministicMocks(page, { messagesMap: {
    "101": { ...group, messages: [{ ...reply, quote }] },
  } });
  await page.goto("/");
  await page.getByTestId("conversation-group-101").click();
  const row = page.getByTestId("message-401");
  const preview = row.getByTitle("定位原消息");
  const compact = (await preview.boundingBox())!.height;
  await row.getByRole("button", { name: "展开全文" }).click();
  await expect(preview).toContainText(quote.text);
  expect((await preview.boundingBox())!.height).toBeGreaterThan(compact);
  await row.getByRole("button", { name: "收起引用" }).click();
  expect((await preview.boundingBox())!.height).toBe(compact);
  await expect(page.getByRole("button", { name: "返回引用处" })).toHaveCount(0);
});

test("a text-only chain retries the selected layer and makes one visit across two verified links", async ({ page }) => {
  const original = message(first.id, first.text, first.sender);
  const older = { sender: first.sender, text: first.text };
  const intermediate = { ...message(second.id, second.text, second.sender), quote: older };
  const latest = { ...reply, quote: { sender: second.sender, text: second.text, parent: older } };
  await setupDeterministicMocks(page, { messagesMap: {
    "101": { ...group, messages: [original, latest] },
  } });
  const probes: string[] = [];
  let fail = true;
  await page.route("**/api/weibo/quote-record?*", route => {
    const params = new URL(route.request().url()).searchParams;
    const id = params.get("messageId");
    const upstream = params.get("upstream") === "true";
    probes.push(id + ":" + upstream);
    if (id === intermediate.id && upstream && fail) {
      fail = false;
      return route.fulfill({ status: 503 });
    }
    const [source, target] = id === latest.id ? [latest, intermediate] : [intermediate, original];
    return route.fulfill({ json: {
      ...group, ok: true, messages: upstream ? [source, target] : [source],
      ...(upstream && { inferredSourceId: target.id }),
    } });
  });
  await page.goto("/");
  await page.getByTestId("conversation-group-101").click();
  const row = page.getByTestId("message-401");
  await row.getByRole("button", { name: "展开 2 条引用" }).click();
  await row.getByRole("button", { name: /周六一起看展吗/ }).click();
  await expect(row.getByText("聊天记录加载失败")).toBeVisible();
  const back = page.getByRole("button", { name: "返回引用处" });
  await expect(back).toHaveCount(0);
  await row.getByRole("button", { name: "重试" }).click();
  await expect(page.getByTestId("message-101").locator('[data-slot="message-bubble"]')).toHaveClass(/ring-highlight/);
  const attempt = ["401:false", "401:true", "201:false", "201:true"];
  expect(probes).toEqual([...attempt, ...attempt]);
  await back.click();
  await expect(row).toBeInViewport();
  await expect(back).toHaveCount(0);
});
