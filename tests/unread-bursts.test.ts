import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ImController } from "@/client/im/controller";
import * as transport from "@/client/im/transport";
import type { WeiboContact, WeiboMessage } from "@/types/im";

const accountId = "offline-fixture";
const upstream = { status: "ok" as const, fetchedAt: 1700000000 };
const row = (id: number): WeiboMessage => ({ id: String(id), time: id, content: "fixture-" + id });
const summary = (id: number, count: number, type = 2): WeiboContact => ({
  user: { id: "999", type, name: "fixture", verified: false, profile_image_url: "" },
  message: row(id), unread_count: count,
});
const inbox = (contact: WeiboContact): transport.ContactsResponse => ({ ok: true, accountId, upstream, contacts: [contact] });
const history = (messages: WeiboMessage[], type = 2): transport.MessagesResponse => ({
  ok: true, accountId, upstream, conversationKey: type === 2 ? "group:999" : "dm:999",
  messages, hasMore: false, nextCursor: null,
});
let client: ImController;
const count = () => client.getSnapshot().contacts[0].unread_count;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible", hasFocus: () => true }));
  vi.spyOn(transport, "postRead").mockResolvedValue({ ok: true, accountId, conversationKey: "group:999" });
  vi.spyOn(transport, "fetchContacts").mockResolvedValue(inbox(summary(100, 5)));
  vi.spyOn(transport, "fetchMessages").mockResolvedValue(history([row(100)]));
  client = new ImController({ onToast: vi.fn(), settings: {
    soundEnabled: false, desktopNotification: false, doNotDisturb: true, notifyOnMentionOnly: false,
  } });
});
afterEach(() => {
  client.stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([1, 2])("counts the whole burst between two inbox previews once, even if Weibo reports one (type %i)", async type => {
  vi.mocked(transport.fetchContacts).mockResolvedValue(inbox(summary(100, 5, type)));
  client.start();
  await vi.advanceTimersByTimeAsync(0);
  expect(count()).toBe(5);
  expect(transport.fetchMessages).not.toHaveBeenCalled();
  const messages = [row(100), row(101), row(101), { ...row(102), isSelf: true }, { ...row(103), isRecalled: true },
    row(104), row(105)];
  vi.mocked(transport.fetchMessages).mockResolvedValue(history(messages, type));
  vi.mocked(transport.fetchContacts).mockResolvedValue(inbox(summary(105, 1, type)));
  await client.refreshContacts();
  expect(count()).toBe(8);
  await client.refreshContacts();
  expect(count()).toBe(8);
  expect(transport.postRead).not.toHaveBeenCalled();
  await client.selectConversation(type === 2 ? "group:999" : "dm:999");
  expect(count()).toBe(8);
  expect(transport.postRead).not.toHaveBeenCalled();
});

it("uses the newest loaded message as the read boundary when the list lags behind", async () => {
  client.start();
  await vi.advanceTimersByTimeAsync(0);
  vi.mocked(transport.fetchMessages).mockResolvedValue(history([row(100), row(101), row(102)]));
  await client.selectConversation("group:999");
  expect(count()).toBe(7);
  await client.markCurrentConversationAsRead();
  client.closeConversation();
  vi.mocked(transport.fetchContacts).mockResolvedValue(inbox(summary(102, 7)));
  await client.refreshContacts();
  expect(count()).toBe(0);
});

it("counts a burst when its chat opens before background history finishes", async () => {
  client.start();
  await vi.advanceTimersByTimeAsync(0);
  const batch = history([row(100), row(101), row(102), row(103)]);
  let finishHistory!: (page: transport.MessagesResponse) => void;
  vi.mocked(transport.fetchMessages).mockImplementation(params => params.maxMid
    ? new Promise(resolve => { finishHistory = resolve; })
    : Promise.resolve(batch));
  vi.mocked(transport.fetchContacts).mockResolvedValue(inbox(summary(103, 1)));
  const refreshing = client.refreshContacts();
  await vi.advanceTimersByTimeAsync(0);
  expect(count()).toBe(6);
  await client.selectConversation("group:999");
  expect(count()).toBe(8);
  finishHistory(batch);
  await refreshing;
  expect(count()).toBe(8);
});
