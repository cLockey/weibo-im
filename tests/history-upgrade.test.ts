import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET as messagesRoute } from "@/app/api/weibo/messages/route";
import { fetchMessages } from "@/client/im/transport";
import { archiveGroupPage, cachedHistory, traceHistory } from "@/server/im/history";
import { readMessages, searchMessages, settleBackfillsForTests } from "@/server/im/read-through";
import { getDatabase, mergeRange, resetStoreForTests, upsertMessages } from "@/server/store";
import { historyStatus } from "@/server/store/history-state";

const session = { accountId: "uid:201", ownUserId: "201", cookie: "synthetic-only" };
const account = session.accountId;
const key = "group:901";
const group = { id: "901", isGroup: true };
const row = (n: number) => ({ id: String(n), mid: String(n), time: n, content: "body-" + n });
const status = () => historyStatus(account, key);
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "weibo-history-upgrade-"));
  vi.stubEnv("WEIBO_IM_DB", path.join(dir, "legacy.sqlite"));
  vi.stubEnv("WEIBO_COOKIE", session.cookie);
  vi.stubEnv("WEIBO_ACCOUNT_ID", session.ownUserId);
  resetStoreForTests();
  vi.stubGlobal("fetch", async () => { throw new Error("offline"); });
});

afterEach(async () => {
  await settleBackfillsForTests();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetStoreForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

function seed(...ids: number[]) {
  upsertMessages(account, key, ids.map(n => ({
    messageId: String(n), ord: BigInt(n), rawJson: JSON.stringify(row(n)),
    bodyText: row(n).content, imageUrl: null, time: n, isRecalled: false,
  })), 1);
}

it("upgrades the v16 cache once, serves malformed rows via desktop transport and repairs only received records", async () => {
  seed(1, 2, 3);
  mergeRange(account, key, { minOrd: BigInt(1), maxOrd: BigInt(3), reachedStart: true });
  getDatabase().exec(`
    update messages set raw_json='{', is_recalled=1, original_json='[', quote_source_id='8' where message_id='1';
    update messages set raw_json='null', preserved_text=null where message_id='2';
    update messages set raw_json='{"id":"3","content":{}}' where message_id='3';
    drop trigger invalidate_history_delete;
    drop table message_ranges_v16;
    drop table history_progress;
    drop table archive_progress;
    drop index messages_by_date;
    update schema_version set version=16;
  `);
  let online = false;
  const cursors: string[] = [];
  vi.stubGlobal("fetch", async (input: string) => {
    if (input.startsWith("/api/weibo/messages?"))
      return messagesRoute(new NextRequest("http://localhost" + input));
    const cursor = new URL(input).searchParams.get("max_mid")!;
    cursors.push(cursor);
    if (!online || cursor !== "0") throw new Error("offline");
    return Response.json({ messages: [row(3), row(2)] });
  });
  const desktopRead = () => fetchMessages({ ...group, expectedAccountId: account });
  for (let attempt = 0; attempt < 2; attempt++) {
    resetStoreForTests();
    const result = await desktopRead();
    expect(result.upstream.status).toBe("unreachable");
    expect(result.messages).toMatchObject([
      { id: "1", content: "body-1", isRecalled: true, quote: { id: "8" } },
      { id: "2", content: "消息暂不可用", summaryOnly: true },
      { id: "3", content: "body-3" },
    ]);
    expect(status()).toMatchObject({ status: "unknown", intervals: [], head: null, earliest: false });
    expect(getDatabase().prepare("select count(*) n from message_ranges_v16").get()?.n).toBe(1);
  }
  online = true;
  expect((await desktopRead()).messages.map(m => m.content)).toEqual(["body-2", "body-3"]);
  await settleBackfillsForTests();
  expect(cursors).toEqual(["0", "0", "0", "2"]);
  expect(status()).toMatchObject({ status: "incomplete", head: "3", connected: false });
  resetStoreForTests();
  online = false;
  expect((await desktopRead()).messages).toHaveLength(3);
  expect(searchMessages(session, { query: "body-1", conversationKey: key, count: 5 })[0].message.isRecalled).toBe(true);
  expect(getDatabase().prepare("select raw_json,original_json from messages where message_id='1'").get())
    .toMatchObject({ raw_json: "{", original_json: "[" });
});

it("requires verified terminal evidence plus a single chain to the latest head, then invalidates on gaps or deletion", async () => {
  let history = [row(3), row(2), row(1)];
  vi.stubGlobal("fetch", async () => Response.json({ messages: history }));
  await traceHistory(session, group, 2);
  resetStoreForTests();
  expect(status()).toMatchObject({ status: "unknown", connected: true, earliest: false, head: "3",
    date: { start: 2, cursor: "1", stop: "crossed" } });
  // Synthetic terminal evidence; WebIM currently never supplies it.
  mergeRange(account, key, { minOrd: BigInt(1), maxOrd: BigInt(3), reachedStart: true });
  resetStoreForTests();
  expect(status().status).toBe("complete");
  expect(historyStatus(account, "dm:901").status).toBe("unknown");
  expect(historyStatus("uid:202", key).status).toBe("unknown");
  seed(6);
  mergeRange(account, key, { minOrd: BigInt(6), maxOrd: BigInt(6), reachedStart: false });
  expect(status()).toMatchObject({ status: "incomplete", earliest: true, head: "3",
    gaps: [{ after: "3", before: "6" }] });
  history = [row(6), row(5), row(4), row(3)];
  await traceHistory(session, group, 5);
  resetStoreForTests();
  expect(status()).toMatchObject({ status: "complete", head: "6", connected: true });
  getDatabase().exec("delete from messages where message_id='4'");
  expect(status()).toMatchObject({ status: "unknown", head: null, earliest: false, date: null });
  expect(cachedHistory(session, group, 0, 10).messages).toHaveLength(5);
});

it("persists a stalled gap and blocks background retries until an explicit retry makes progress", async () => {
  seed(1);
  const cursors: string[] = [];
  let repaired = false;
  vi.stubGlobal("fetch", async (url: string) => {
    const cursor = new URL(url).searchParams.get("max_mid")!;
    cursors.push(cursor);
    return Response.json({ messages: cursor === "0" ? [row(5), row(4)] :
      repaired ? [row(4), row(3), row(2), row(1)] : [row(4)] });
  });
  for (let pass = 0; pass < 2; pass++) {
    await readMessages(session, { ...group, before: null, count: 20 });
    await settleBackfillsForTests();
    resetStoreForTests();
    expect(status().status).toBe("incomplete");
  }
  expect(cursors).toEqual(["0", "4", "0"]);
  repaired = true;
  await readMessages(session, { ...group, before: "4", count: 20 });
  expect(status()).toMatchObject({ connected: true, earliest: false, status: "unknown" });
});

it("does not repeatedly probe a stalled archive head or treat an empty response as an endpoint", async () => {
  const upstream = vi.fn(async () => Response.json({ messages: [] }));
  vi.stubGlobal("fetch", upstream);
  for (let pass = 0; pass < 2; pass++) {
    expect(await archiveGroupPage(session, group.id, BigInt(9), true)).toBe(false);
    resetStoreForTests();
  }
  expect(upstream).toHaveBeenCalledTimes(1);
  await traceHistory(session, group, 1);
  resetStoreForTests();
  expect(status()).toMatchObject({ status: "unknown", head: null, earliest: false, date: { stop: "stalled" } });
});

it("keeps an interrupted date cursor despite a new head and rolls back progress with its page", async () => {
  const cursors: string[] = [];
  let fail = true;
  vi.stubGlobal("fetch", async (input: string) => {
    const cursor = new URL(input).searchParams.get("max_mid")!;
    cursors.push(cursor);
    if (cursor === "0") return Response.json({ messages: [row(8), row(7)] });
    if (fail) throw new Error("offline");
    return Response.json({ messages: [row(7), row(6), row(5)] });
  });
  await expect(traceHistory(session, group, 6)).rejects.toThrow("offline");
  resetStoreForTests();
  expect(status().date).toEqual({ start: 6, cursor: "7", stop: "budget" });
  seed(100);
  fail = false;
  getDatabase().exec(`create trigger reject_date before update of cursor on history_progress
    begin select raise(abort,'interrupted'); end`);
  await expect(traceHistory(session, group, 6)).rejects.toThrow("interrupted");
  expect(status().date?.cursor).toBe("7");
  expect(cachedHistory(session, group, 0, 7).messages).toHaveLength(0);
  getDatabase().exec("drop trigger reject_date");
  resetStoreForTests();
  expect(await traceHistory(session, group, 6)).toMatchObject({ stop: "crossed", cursor: "5" });
  expect(cursors).toEqual(["0", "7", "7", "7"]);
  expect(status()).toMatchObject({ status: "incomplete", head: "8", date: { stop: "crossed" } });
});
