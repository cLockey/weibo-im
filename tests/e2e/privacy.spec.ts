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

test("privacy hides mentions and quoted names without changing the draft or losing the option to remove the mention", async ({ page }) => {
  const messages = SYNTHETIC_MESSAGES_GROUP_101;
  const link = "https://example.test/reading";
  await setupDeterministicMocks(page, { messagesMap: { "101": {
    ...messages,
    messages: messages.messages.map(message => message.id === "1003" ? {
      ...message, text: link, content: link, url_objects: [{ url_ori: link, status: { user: { screen_name: "测试账号" } } }],
    } : message.id !== "1002" ? message : {
      ...message, text: "@成员A 明天见", content: "@成员A 明天见",
      quote: { id: "1001", sender: "成员A", text: "群A第一条消息" },
    }),
  } } });
  await page.goto("/");
  const group = page.getByTestId("conversation-group-101");
  await group.click();
  const editor = page.getByRole("textbox", { name: "消息内容" });
  const message = page.getByTestId("message-1001");
  await message.hover();
  await message.getByRole("button", { name: "引用回复" }).click();
  await expect(page.getByTestId("message-1003")).toContainText("测试账号");
  await expect(editor).toHaveText("@成员A ");
  await page.getByRole("button", { name: "开启隐私模式" }).click();
  await expect(page.getByTestId("message-1002")).toContainText("@**** 明天见");
  await expect(page.getByTestId("message-1003")).toHaveText(/分享的链接/);
  await expect(page.getByTestId("message-1003")).not.toContainText("测试账号");
  await expect(page.locator("body")).not.toContainText("成员A");
  await expect(editor).toBeEmpty();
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
