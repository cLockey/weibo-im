import { expect, test, type Page } from "@playwright/test";
import { SYNTHETIC_CONTACTS_RESPONSE, SYNTHETIC_MESSAGES_GROUP_101 } from "../fixtures/synthetic-data";
import { setupDeterministicMocks } from "./helpers/mock-network";

async function setFocus(page: Page, focused: boolean) {
  await page.evaluate(value => {
    Object.defineProperty(document, "hasFocus", { configurable: true, value: () => value });
    window.dispatchEvent(new Event(value ? "focus" : "blur"));
  }, focused);
}

async function openLongChat(page: Page, unread: number) {
  await page.clock.install();
  const messages = Array.from({ length: 20 }, (_, index) => ({
    ...SYNTHETIC_MESSAGES_GROUP_101.messages[0],
    id: String(1001 + index), mid: String(1001 + index), time: 1700000100 + index,
    text: "模拟消息 " + index, content: "模拟消息 " + index,
  }));
  const group = { ...SYNTHETIC_CONTACTS_RESPONSE.contacts[0], message: messages[19], unread_count: unread };
  const newMessages = [1021, 1022].map(id => ({
    ...messages[19], id: String(id), mid: String(id), time: 1700000000 + id, text: "新增 " + id, content: "新增 " + id,
  }));
  const { getRecordedReads } = await setupDeterministicMocks(page, {
    contactsResponse: { ...SYNTHETIC_CONTACTS_RESPONSE, contacts: [group] },
    messagesMap: { "101": { ...SYNTHETIC_MESSAGES_GROUP_101, messages, hasMore: false, nextCursor: null } },
    pollResponseMap: { "101": { ...SYNTHETIC_MESSAGES_GROUP_101, newMessages } },
  });
  await page.goto("/");
  const row = page.getByTestId("conversation-group-101");
  await row.click();
  await expect(page.getByTestId("message-1020")).toBeAttached();
  return { getRecordedReads, log: page.getByRole("log"), badge: row.getByTestId("conversation-unread-badge") };
}

test("a visible unfocused chat keeps new messages until the focused reader reaches the live bottom", async ({ page }) => {
  const { getRecordedReads, log, badge } = await openLongChat(page, 0);
  await expect(page.getByTestId("message-1020")).toBeInViewport();
  await setFocus(page, false);
  await page.clock.fastForward(4500);
  await expect(page.getByTestId("message-1022")).toBeInViewport();
  await expect(badge).toHaveText("2");
  expect(getRecordedReads()).toHaveLength(0);
  await log.evaluate(element => { element.scrollTop -= 45; });
  await setFocus(page, true);
  await page.clock.fastForward(4500);
  await expect(badge).toHaveText("2");
  expect(getRecordedReads()).toHaveLength(0);
  await log.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await expect(badge).toHaveCount(0);
  expect(getRecordedReads()).toHaveLength(1);
});

test("the initial unread divider and background arrivals preserve unread until refocusing at the bottom", async ({ page }) => {
  const { getRecordedReads, badge } = await openLongChat(page, 20);
  await expect(page.getByTestId("message-1020")).not.toBeInViewport();
  await page.clock.fastForward(4500);
  await expect(badge).toHaveText("22");
  await setFocus(page, false);
  await page.getByTitle("回到最新消息").click();
  await expect(page.getByTestId("message-1022")).toBeInViewport();
  await expect(badge).toHaveText("22");
  expect(getRecordedReads()).toHaveLength(0);
  await setFocus(page, true);
  await expect(badge).toHaveCount(0);
  expect(getRecordedReads()).toHaveLength(1);
});

test("manual mark read works while parked at the unread divider", async ({ page }) => {
  const { getRecordedReads, badge } = await openLongChat(page, 20);
  await expect(page.getByTestId("message-1020")).not.toBeInViewport();
  await expect(badge).toHaveText("20");
  expect(getRecordedReads()).toHaveLength(0);
  await page.getByTestId("mark-read").click();
  await expect(badge).toHaveCount(0);
  expect(getRecordedReads()).toHaveLength(1);
});
