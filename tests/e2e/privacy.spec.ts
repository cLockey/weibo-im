import { expect, test } from "@playwright/test";
import { SYNTHETIC_ACCOUNT_ID, SYNTHETIC_CONTACTS_RESPONSE, SYNTHETIC_MESSAGES_GROUP_101 } from "../fixtures/synthetic-data";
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

test("an unopened avatar, unread total and filter survive a zero-count contacts refresh", async ({ page }) => {
  await page.clock.install();
  const { getRecordedReads } = await setupDeterministicMocks(page);
  let first = true;
  await page.route("**/api/weibo/contacts*", async route => {
    const contacts = SYNTHETIC_CONTACTS_RESPONSE.contacts.map(row => ({
      ...row, unread_count: first && row.user.id === "101" ? 1 : 0, hasMention: false,
    }));
    // Changing the order gives us a visible signal that the new snapshot has actually rendered.
    await route.fulfill({ json: { ...SYNTHETIC_CONTACTS_RESPONSE, contacts: first ? contacts : contacts.reverse() } });
  });
  await page.goto("/");
  const group = page.getByTestId("conversation-group-101");
  const total = page.getByLabel("会话筛选").getByText("1", { exact: true });
  await expect(group.getByTestId("conversation-unread-badge")).toHaveText("1");
  await page.getByRole("button", { name: "开启隐私模式" }).click();
  await expect(group).toHaveAccessibleName("群聊 1，未读 1 条");
  first = false;
  await page.clock.fastForward(12_500);
  await expect(group).toHaveAccessibleName("群聊 3，未读 1 条");
  await expect(group.getByTestId("conversation-unread-badge")).toHaveText("1");
  await expect(total).toBeVisible();
  await page.getByLabel("会话筛选").getByRole("button", { name: /^未读/ }).click();
  await expect(group).toBeVisible();
  await expect(page.getByTestId("conversation-dm-303")).toHaveCount(0);
  expect(getRecordedReads()).toEqual([]);
  await group.click();
  await expect(page.getByTestId("message-1001")).toBeVisible();
  await expect(total).toHaveCount(0);
  await expect(group).toHaveCount(0);
  expect(getRecordedReads()).toMatchObject([{ id: "101", isGroup: true }]);
});

test("privacy shows exact counts on avatars and in the unread total even above 99", async ({ page }) => {
  const contacts = SYNTHETIC_CONTACTS_RESPONSE.contacts.map((row, index) => ({
    ...row, unread_count: [0, 33, 125][index],
  }));
  await setupDeterministicMocks(page, { contactsResponse: { ...SYNTHETIC_CONTACTS_RESPONSE, contacts } });
  await page.goto("/");
  await page.getByRole("button", { name: "开启隐私模式" }).click();
  await expect(page.getByTestId("conversation-group-101")).toHaveText("");
  await expect(page.getByTestId("conversation-group-202")).toHaveText("33");
  const dm = page.getByTestId("conversation-dm-303");
  await expect(dm).toHaveText("125");
  await expect(page.getByLabel("会话筛选").getByText("158", { exact: true })).toBeVisible();
  await expect(dm).toHaveAccessibleName("私信 3，未读 125 条");
  await expect(page.locator("body")).not.toContainText(/河湾读书群|河湾分享群|用户小明|最新消息/);
});

test("privacy mode masks an open chat and Agent scope, persists on reload and restores identities on exit", async ({ page }) => {
  const groupMessages = SYNTHETIC_MESSAGES_GROUP_101;
  await setupDeterministicMocks(page, {
    messagesMap: {
      "101": {
        ...groupMessages,
        messages: groupMessages.messages.map(message => message.id === "1002" ? {
          ...message, isSelf: true, sender_id: SYNTHETIC_ACCOUNT_ID,
          from_uid: SYNTHETIC_ACCOUNT_ID, sender_screen_name: "测试账号",
        } : message),
      },
    },
  });
  await page.route("**/api/agent/agents", route => route.fulfill({ json: { ok: true, agents: [] } }));
  await page.goto("/");
  const header = page.getByTestId("sidebar-title");
  const group = page.getByTestId("conversation-group-101");
  const dm = page.getByTestId("conversation-dm-303");
  const title = page.getByTestId("message-pane").getByRole("heading", { level: 2 });
  const selfAvatar = page.locator('img[src*="test-self.jpg"]');
  const names = /测试账号|河湾读书群|河湾分享群|用户小明|成员A/;
  await expect(header).toHaveText("消息");
  await expect(header.locator("img")).toHaveCount(0);
  await group.click();
  await expect(title).toHaveText("河湾读书群");
  await expect(page.getByTestId("message-1001")).toContainText("成员A");
  await expect(selfAvatar).toHaveCount(1);
  await page.getByTestId("agent-panel-toggle").click();
  await expect(page.getByTestId("agent-scope")).toContainText("河湾读书群");

  await page.getByRole("button", { name: "开启隐私模式" }).click();
  await expect(header).toHaveText("隐私模式");
  await expect(header.locator("img")).toHaveCount(0);
  await expect(selfAvatar).toHaveCount(0);
  for (const row of [group, page.getByTestId("conversation-group-202"), dm]) {
    await expect(row).toHaveText(/^\d*$/);
    await expect(row).not.toHaveAccessibleName(names);
    await expect(row.locator("img")).toBeVisible();
    await expect(row.locator("img")).not.toHaveAttribute("alt", names);
  }
  await expect(title).toHaveText("群聊 · ****");
  await expect(page.getByTestId("message-1001")).toContainText("群A第一条消息");
  await expect(page.getByTestId("message-1002")).toContainText("群A第二条消息");
  await expect(page.getByTestId("agent-scope")).toContainText("群聊");
  await expect(group).toHaveAttribute("aria-pressed", "true");
  await expect(dm).toHaveAccessibleName(/私信 .*，未读/);
  await expect(page.locator("body")).not.toContainText(names);
  await page.getByTestId("agent-panel-toggle").click();
  await page.reload();
  await expect(header).toHaveText("隐私模式");
  await expect(page.getByTestId("empty-conversation")).toBeVisible();
  await expect(dm).toHaveText("2");
  await dm.click();
  await expect(title).toHaveText("私信 · ****");
  await expect(page.getByTestId("message-3001")).toContainText("私信消息内容");
  await page.getByRole("button", { name: "接收消息提醒" }).click();
  await expect(page.getByRole("status").filter({ hasText: "已开启此会话免打扰" })).toContainText("私信通知");
  await expect(page.locator("body")).not.toContainText(names);

  await page.getByRole("button", { name: "关闭隐私模式" }).click();
  await expect(title).toHaveText("用户小明");
  await expect(dm).toContainText("用户小明");
  await expect(group).toContainText("群A最新消息");
  await expect(header).toHaveText("消息");
  await expect(header.locator("img")).toHaveCount(0);
  await expect(page.getByRole("complementary").filter({ has: header }).locator('img[src*="test-self.jpg"]')).toHaveCount(0);
});

test("privacy keeps message mentions and quote authors original while preserving the reply flow and link-card hiding", async ({ page }) => {
  const messages = SYNTHETIC_MESSAGES_GROUP_101;
  const link = "https://example.test/reading";
  const quotedText = "@测试账号 群A第一条消息 @成员A [太开心] [@测试别名] 也在";
  const replyText = "@成员A 明天见。@测试账号看这里 @测试别名[太开心] [@测试账号] @成员A@测试别名";
  await setupDeterministicMocks(page, { messagesMap: { "101": {
    ...messages,
    messages: messages.messages.map(message => {
      if (message.id === "1001") {
        return { ...message, text: quotedText, content: quotedText };
      }
      if (message.id === "1002") {
        return { ...message, text: replyText, content: replyText,
          quote: { id: "1001", sender: "成员A", text: quotedText } };
      }
      return { ...message, text: link, content: link,
        url_objects: [{ url_ori: link, status: { user: { screen_name: "测试账号" } } }] };
    }),
  } } });
  await page.goto("/");
  const group = page.getByTestId("conversation-group-101");
  await group.click();
  const editor = page.getByRole("textbox", { name: "消息内容" });
  const source = page.getByTestId("message-1001");
  await source.hover();
  await source.getByRole("button", { name: "引用回复" }).click();
  await expect(page.getByTestId("message-1003")).toContainText("测试账号");
  await expect(editor).toHaveText("@成员A ");
  await page.getByRole("button", { name: "开启隐私模式" }).click();
  const reply = page.getByTestId("message-1002");
  await expect(reply).toContainText("@成员A 明天见。@测试账号看这里 @测试别名");
  await expect(reply).toContainText("[@测试账号] @成员A@测试别名");
  await expect(reply).not.toContainText("成员B");
  await expect(reply.getByRole("link", { name: "@成员A" }).first()).toBeVisible();
  await expect(reply.getByRole("link", { name: /测试账号/ }).first()).toBeVisible();
  await expect(reply.getByRole("link", { name: /测试别名/ }).first()).toBeVisible();
  const quote = reply.getByTitle("定位原消息");
  await expect(quote).toHaveCount(1);
  await expect(quote).toContainText("成员A：@测试账号 群A第一条消息 @成员A");
  await expect(quote).toContainText("[@测试别名] 也在");
  await expect(quote.getByAltText("[太开心]")).toHaveCount(1);
  await expect(source).toContainText("@测试账号 群A第一条消息");
  await expect(source).toContainText("@成员A");
  await expect(source).toContainText("[@测试别名] 也在");
  await expect(source.getByAltText("[太开心]")).toHaveCount(1);
  await expect(page.getByTestId("message-1003")).toHaveText(/分享的链接/);
  await expect(page.getByTestId("message-1003")).not.toContainText("测试账号");
  const draft = page.getByRole("form", { name: "撰写消息" });
  const draftQuote = draft.getByRole("button", { name: /查看引用全文/ });
  await expect(draftQuote).toContainText("回复 成员A");
  await expect(draftQuote).toContainText("@测试账号 群A第一条消息 @成员A");
  await expect(draftQuote).toContainText("[@测试别名] 也在");
  await expect(draftQuote.getByAltText("[太开心]")).toHaveCount(1);
  await expect(editor).toBeEmpty();
  const cancelMention = page.getByRole("button", { name: "取消提及被引用的成员" });
  await expect(cancelMention).toContainText("@成员A");
  await editor.fill("草稿");
  await group.click();
  await expect(page.getByTestId("empty-conversation")).toBeVisible();
  await group.click();
  await expect(editor).toHaveText("草稿");
  await page.getByRole("button", { name: "关闭隐私模式" }).click();
  await expect(editor).toHaveText("@成员A 草稿");
  await page.getByRole("button", { name: "开启隐私模式" }).click();
  await page.getByRole("button", { name: "取消提及被引用的成员" }).click();
  await page.getByRole("button", { name: "关闭隐私模式" }).click();
  await expect(editor).toHaveText("草稿");
  await expect(page.getByRole("button", { name: "取消引用" })).toBeVisible();
});

test("privacy keeps group mentions original when the current profile is unavailable", async ({ page }) => {
  const text = "@成员A 明天见 @测试账号 [@测试别名]";
  await setupDeterministicMocks(page, { messagesMap: { "101": {
    ...SYNTHETIC_MESSAGES_GROUP_101,
    hasMore: false, nextCursor: null,
    messages: [{ ...SYNTHETIC_MESSAGES_GROUP_101.messages[0], text, content: text }],
  } } });
  await page.route("**/api/weibo/profile", route => route.fulfill({ status: 503, json: { ok: false } }));
  await page.goto("/");
  await page.getByRole("button", { name: "开启隐私模式" }).click();
  await page.getByTestId("conversation-group-101").click();
  const row = page.getByTestId("message-1001");
  await expect(row).toContainText("@成员A 明天见 @测试账号 [@测试别名]");
  await expect(row.getByRole("link")).toHaveCount(3);
});

test("privacy keeps the original auto mention when sending a group reply", async ({ page }) => {
  await setupDeterministicMocks(page);
  await page.route("**/api/weibo/send", route => route.fulfill({
    json: { ok: true, accountId: SYNTHETIC_ACCOUNT_ID, conversationKey: "group:101" },
  }));
  await page.goto("/");
  await page.getByTestId("conversation-group-101").click();
  const message = page.getByTestId("message-1001");
  await message.hover();
  await message.getByRole("button", { name: "引用回复" }).click();
  const editor = page.getByRole("textbox", { name: "消息内容" });
  await expect(editor).toHaveText("@成员A ");
  await page.getByRole("button", { name: "开启隐私模式" }).click();
  await expect(editor).toBeEmpty();
  await expect(page.getByRole("button", { name: "取消提及被引用的成员" })).toContainText("@成员A");
  await editor.fill("草稿");
  const request = page.waitForRequest("**/api/weibo/send");
  await editor.press("Enter");
  expect((await request).postDataJSON()).toMatchObject({
    conversationKey: "group:101",
    text: "@成员A 草稿",
  });
});
