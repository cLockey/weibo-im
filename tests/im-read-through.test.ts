import { lookupQuote } from "@/server/im/quote-lookup";
import { applyBannerFilters, saveBannerFilter } from "@/server/im/banner-filter";
import { emptyBannerFilter } from "@/domain/im/banner-filter";
import { normalizeMessage } from "@/server/weibo/normalize";
import { cachedHistory, traceHistory, archiveGroupPage } from "@/server/im/history";
import { historyRequest } from "@/server/im/history-queue";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  readContacts,
  readLatestMessages,
  readMessages,
  readQuoteRecord,
  searchMessages,
  searchMessagesAsync,
  settleBackfillsForTests,
} from "@/server/im/read-through";
import type { ReadMessagesResult } from "@/server/im/read-through";
import { readTimeline } from "@/server/im/timeline";
import { MAX_QUOTE_DEPTH } from "@/domain/im/message-quote";
import {
  countMessages,
  getDatabase,
  listRanges,
  listStoredContacts,
  readSyncState,
  replaceContactsSnapshot,
  mergeRange,
  messageOrdFromId,
  resetStoreForTests,
  storeGlobals,
  upsertMessages,
} from "@/server/store";
import type { MessageUpsert } from "@/server/store";
import * as messageStore from "@/server/store/messages";
import { getServerSession, type ServerSession } from "@/server/weibo/session";
import { GroupArchive } from "@/server/im/group-archive";

const SESSION: ServerSession = {
  cookie: "synthetic-cookie-only",
  accountId: "uid:9001",
  ownUserId: "9001",
};
const KEY = "group:101";

interface RawUpstreamMessage {
  id: string;
  mid: string;
  content: string;
  time: number;
  from_uid: number;
  type?: number;
  recall_status?: number;
}

function makeHistory(total: number, firstOrdinal = 1): RawUpstreamMessage[] {
  return Array.from({ length: total }, (unusedValue, index) => {
    const ordinal = firstOrdinal + index;
    return {
      id: String(1000 + ordinal),
      mid: String(1000 + ordinal),
      content: `message-${1000 + ordinal}`,
      time: 1700000000 + ordinal,
      from_uid: 9001,
    };
  });
}

/**
 * Freezes `Date.now` without faking `setTimeout`: the backfill waits between pages, so a fully
 * faked timer set would deadlock `settleBackfillsForTests`.
 */
function useFrozenClock(): void {
  vi.useFakeTimers({ toFake: ["Date"] });
}

function advanceClock(milliseconds: number): void {
  vi.setSystemTime(Date.now() + milliseconds);
}

interface UpstreamHarness {
  calls: URL[];
  messageCalls: () => URL[];
  /** Calls for the head of the conversation, as opposed to an older page or a backfill page. */
  latestPageCalls: () => URL[];
}

function installUpstream(
  history: RawUpstreamMessage[],
  options: { contacts?: unknown[]; status?: number } = {}
): UpstreamHarness {
  const calls: URL[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const url = new URL(String(input));
      calls.push(url);
      if (options.status && options.status !== 200) {
        return new Response("", { status: options.status });
      }
      if (url.pathname.includes("contacts.json")) {
        return Response.json({ contacts: options.contacts ?? [] });
      }
      const maxMid = url.searchParams.get("max_mid") ?? url.searchParams.get("max_id") ?? "0";
      const count = Number(url.searchParams.get("count") ?? "20");
      const page = history
        .filter((item) => maxMid === "0" || BigInt(item.id) <= BigInt(maxMid))
        .sort((first, second) => (BigInt(first.id) < BigInt(second.id) ? 1 : -1))
        .slice(0, count);
      return Response.json(url.pathname.endsWith("/conversation.json") ? { direct_messages: page } : { messages: page });
    })
  );
  const messageCalls = () => calls.filter((url) => !url.pathname.includes("contacts.json"));
  return {
    calls,
    messageCalls,
    latestPageCalls: () =>
      messageCalls().filter(
        (url) => (url.searchParams.get("max_mid") ?? url.searchParams.get("max_id") ?? "0") === "0"
      ),
  };
}

function seed(ids: string[], overrides: Partial<MessageUpsert> = {}): void {
  const records = ids.map((id) => ({
    messageId: id,
    ord: messageOrdFromId(id),
    time: 1700000000 + Number(id),
    rawJson: JSON.stringify({ id, mid: id, content: `message-${id}`, time: 1700000000 + Number(id), from_uid: 9001 }),
    isRecalled: false,
    bodyText: `message-${id}`,
    imageUrl: null,
    ...overrides,
  }));
  upsertMessages(SESSION.accountId, KEY, records, Math.floor(Date.now() / 1000));
}

function ids(messages: { id: string | number }[]): string[] {
  return messages.map((message) => String(message.id));
}

beforeEach(() => {
  resetStoreForTests();
});

afterEach(async () => {
  await settleBackfillsForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("account identity", () => {
  function writeSessionFile(body: unknown): void {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "weibo-session-"));
    const file = path.join(directory, "weibo-session.json");
    fs.writeFileSync(file, JSON.stringify(body));
    vi.stubEnv("WEIBO_COOKIE", "");
    vi.stubEnv("WEIBO_SESSION_FILE", file);
  }

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("names the account by the verified uid, so a renewed cookie keeps the same history", () => {
    writeSessionFile({ cookie: "SUB=first", uid: "9001", store: "ab".repeat(16) });
    const first = getServerSession();
    writeSessionFile({ cookie: "SUB=renewed", uid: "9001", store: "ab".repeat(16) });
    const renewed = getServerSession();
    expect(first).toEqual({ cookie: "SUB=first", accountId: "uid:9001", ownUserId: "9001" });
    expect(renewed?.accountId).toBe(first?.accountId);
  });

  it("treats a credential without its account as no session at all", () => {
    for (const body of [
      { cookie: "SUB=from-before-uids" },
      { cookie: "SUB=x", uid: "" },
      { cookie: "SUB=x", uid: "12a" },
      { cookie: "", uid: "9001" },
    ]) {
      writeSessionFile(body);
      expect(getServerSession()).toBeNull();
    }
    vi.stubEnv("WEIBO_COOKIE", "SUB=env-only");
    vi.stubEnv("WEIBO_ACCOUNT_ID", "");
    expect(getServerSession()).toBeNull();
  });
});

describe("cookie namespace adoption", () => {
  const LEGACY_OLD = "cookie:" + "a".repeat(64);
  const LEGACY_NEW = "cookie:" + "b".repeat(64);

  function legacyUpsert(accountId: string, id: string, seenAt: number, overrides: Partial<MessageUpsert> = {}) {
    upsertMessages(accountId, KEY, [{
      messageId: id,
      ord: messageOrdFromId(id),
      time: 1700000000 + Number(id),
      rawJson: JSON.stringify({ id, mid: id, content: `${accountId}-${id}`, time: 1700000000 + Number(id), from_uid: 7 }),
      isRecalled: false,
      bodyText: `${accountId}-${id}`,
      imageUrl: null,
      ...overrides,
    }], seenAt);
  }

  function contactRow(conversationKey: string) {
    return {
      conversationKey, rawJson: JSON.stringify({ user: { id: 1 } }), unreadCount: 0,
      lastMessageId: null, lastMessageOrd: null, position: 0,
    };
  }

  it("merges every cookie namespace into the uid namespace exactly once", async () => {
    legacyUpsert(LEGACY_OLD, "1001", 100);
    legacyUpsert(LEGACY_OLD, "1002", 100);
    legacyUpsert(LEGACY_NEW, "1002", 200, { isRecalled: true, bodyText: null });
    legacyUpsert(LEGACY_NEW, "1003", 200);
    mergeRange(LEGACY_OLD, KEY, { minOrd: messageOrdFromId("1001"), maxOrd: messageOrdFromId("1002"), reachedStart: true });
    mergeRange(LEGACY_NEW, KEY, { minOrd: messageOrdFromId("1002"), maxOrd: messageOrdFromId("1003"), reachedStart: false });
    replaceContactsSnapshot(LEGACY_OLD, [contactRow("group:1")], 100);
    replaceContactsSnapshot(LEGACY_NEW, [contactRow("group:2")], 200);

    installUpstream([], { status: 503 });
    const result = await readContacts(SESSION);

    // The newest mirror is the one served while Weibo is unreachable.
    expect(result.upstream.status).toBe("unreachable");
    expect(listStoredContacts(SESSION.accountId).map((row) => row.conversationKey)).toEqual(["group:2"]);
    expect(countMessages(SESSION.accountId, KEY)).toBe(3);
    // Adopt message content, never the legacy namespace's completeness claim.
    expect(listRanges(SESSION.accountId, KEY)).toEqual([]);
    const merged = getDatabase()
      .prepare("select preserved_text, is_recalled, first_seen_at, last_seen_at from messages where account_id = ? and message_id = '1002'")
      .get(SESSION.accountId);
    // A body captured before the recall is kept, and so is the recall itself.
    expect(merged).toEqual({ preserved_text: `${LEGACY_OLD}-1002`, is_recalled: 1, first_seen_at: 100, last_seen_at: 200 });
    for (const table of ["messages", "message_ranges", "contacts"]) {
      expect(getDatabase().prepare(`select count(*) as total from ${table} where account_id like 'cookie:%'`).get())
        .toEqual({ total: 0 });
    }
  });

  it("never replaces history the uid namespace already holds", async () => {
    seed(["1001"]);
    replaceContactsSnapshot(SESSION.accountId, [contactRow("group:current")], 300);
    legacyUpsert(LEGACY_OLD, "1001", 50);
    replaceContactsSnapshot(LEGACY_OLD, [contactRow("group:stale")], 50);

    installUpstream([], { status: 503 });
    await readContacts(SESSION);

    expect(listStoredContacts(SESSION.accountId).map((row) => row.conversationKey)).toEqual(["group:current"]);
    const row = getDatabase()
      .prepare("select preserved_text from messages where account_id = ? and message_id = '1001'")
      .get(SESSION.accountId);
    expect(row).toEqual({ preserved_text: "message-1001" });
  });
});

describe("latest page read-through", () => {
  it("stores the upstream page, serves it oldest first, and honours the 2 second TTL", async () => {
    const upstream = installUpstream(makeHistory(3));

    const first = await readMessages(SESSION, { id: "101", isGroup: true, before: null, count: 20 });
    expect(ids(first.messages)).toEqual(["1001", "1002", "1003"]);
    expect(first.conversationKey).toBe("group:101");
    expect(first.hasMore).toBe(false);
    expect(first.nextCursor).toBe("1001");
    expect(first.upstream.status).toBe("ok");
    expect(typeof first.upstream.fetchedAt).toBe("number");
    expect(upstream.messageCalls()).toHaveLength(1);

    const second = await readMessages(SESSION, { id: "101", isGroup: true, before: null, count: 20 });
    expect(ids(second.messages)).toEqual(["1001", "1002", "1003"]);
    expect(upstream.messageCalls()).toHaveLength(1);
  });

  it("shares one upstream call and one backfill between concurrent readers of the same page", async () => {
    // The page must be full so the readers reach the backfill path at all: a short page sets
    // reachedStart and hides the duplicate scheduling this guards against.
    const upstream = installUpstream(makeHistory(60));

    const [first, second, third] = await Promise.all([
      readMessages(SESSION, { id: "101", isGroup: true, before: null, count: 5 }),
      readMessages(SESSION, { id: "101", isGroup: true, before: null, count: 5 }),
      readMessages(SESSION, { id: "101", isGroup: true, before: null, count: 5 }),
    ]);

    expect(ids(first.messages)).toEqual(ids(second.messages));
    expect(ids(second.messages)).toEqual(ids(third.messages));

    await settleBackfillsForTests();

    const latestPageCalls = upstream
      .messageCalls()
      .filter((url) => (url.searchParams.get("max_mid") ?? "0") === "0");
    expect(latestPageCalls).toHaveLength(1);
    // One shared latest page plus a single five page walk, not one walk per reader.
    expect(upstream.messageCalls()).toHaveLength(6);
  });

  it("does not let an older page refresh the latest page TTL", async () => {
    const upstream = installUpstream(makeHistory(20));

    const older = await readMessages(SESSION, { id: "101", isGroup: true, before: "1010", count: 5 });
    await settleBackfillsForTests();
    // The upstream page repeats the cursor record, so a page of five yields four rows below it.
    expect(ids(older.messages)).toEqual(["1006", "1007", "1008", "1009"]);
    // `fetchedAt` means "last successful latest page fetch"; an older page says nothing about the head.
    expect(older.upstream.fetchedAt).toBeNull();
    expect(upstream.latestPageCalls()).toHaveLength(0);

    const latest = await readMessages(SESSION, { id: "101", isGroup: true, before: null, count: 5 });
    expect(upstream.latestPageCalls()).toHaveLength(1);
    expect(ids(latest.messages)).toEqual(["1016", "1017", "1018", "1019", "1020"]);
    expect(typeof latest.upstream.fetchedAt).toBe("number");
  });

  it("filters account broadcasts at read time but still pages from the raw window", async () => {
    const upstream = installUpstream([
      { id: "1001", mid: "1001", content: "粉丝群通知", time: 1700000001, from_uid: 0, type: 12 },
      { id: "1002", mid: "1002", content: "粉丝群通知", time: 1700000002, from_uid: 0, type: 12 },
    ]);

    const result = await readMessages(SESSION, { id: "101", isGroup: true, before: null, count: 2 });
    await settleBackfillsForTests();

    expect(result.messages).toEqual([]);
    expect(result.nextCursor).toBe("1001");
    expect(result.hasMore).toBe(true);
    expect(countMessages(SESSION.accountId, KEY)).toBe(2);
    expect(upstream.messageCalls().length).toBeGreaterThanOrEqual(1);
  });

  it("keeps group activity visible in history, polls and stored search", async () => {
    const events = [
      { type: 322, sub_type: 101, content: "Example member joined the group" },
      { type: 321, sub_type: 101, content: "Example member earned the lucky badge" },
      { type: 321, sub_type: 101, content: "Example member had the luckiest draw" },
      { type: 12, content: "Example account broadcast" },
    ];
    installUpstream(makeHistory(events.length).map((raw, index) => ({ ...raw, ...events[index] })));

    const scope = { id: "101", isGroup: true };
    const result = await readMessages(SESSION, { ...scope, before: null, count: 20 });
    expect(result.messages.map(message => message.content)).toEqual(events.slice(0, 3).map(event => event.content));
    expect(result.messages.map(message => message.kind)).toEqual(["join-notice", "system-notice", "system-notice"]);
    expect((await readLatestMessages(SESSION, scope)).newMessages).toEqual(result.messages);
    const query = { query: "Example", conversationKey: KEY, count: 20 };
    for (const hits of [searchMessages(SESSION, query), await searchMessagesAsync(SESSION, query)]) {
      expect(ids(hits.map(hit => hit.message)).sort()).toEqual(["1001", "1002", "1003"]);
    }

    // A short page can pause interactive paging without certifying completeness.
    const offline = installUpstream([], { status: 503 });
    const cached = await readMessages(SESSION, { ...scope, before: "1004", count: 20 });
    expect(offline.calls).toHaveLength(0);
    expect(cached.messages).toEqual(result.messages);
    expect(cached.hasMore).toBe(false);
  });

  it("re-normalizes isSelf from the current configuration instead of the stored record", async () => {
    installUpstream(makeHistory(1));

    const asOwner = await readMessages(SESSION, { id: "101", isGroup: true, before: null, count: 20 });
    expect(asOwner.messages[0].isSelf).toBe(true);

    const asOther = await readMessages(
      { ...SESSION, ownUserId: "4242" },
      { id: "101", isGroup: true, before: null, count: 20 }
    );
    expect(asOther.messages[0].isSelf).toBe(false);
  });
});

describe("stored attachment rehydration", () => {
  it("does not resurrect an old generated image URL for a typed file attachment", async () => {
    const messageId = "4101";
    seed([messageId], {
      rawJson: JSON.stringify({
        id: messageId,
        mid: messageId,
        content: "文件消息",
        media_type: 5,
        fids: ["synthetic_file_fid"],
        time: 1700000000,
        from_uid: 9001,
      }),
      // This is the legacy stored shape, not a real attachment or session value.
      imageUrl: "https://upload.api.weibo.com/2/mss/msget?fid=synthetic_file_fid&source=209678993",
    });
    // The paging cursor itself must also be covered for this to be a store-only read.
    seed(["4102"]);
    mergeRange(SESSION.accountId, KEY, {
      minOrd: BigInt(messageId), maxOrd: BigInt("4102"), reachedStart: true,
    });

    const result = await readMessages(SESSION, { id: "101", isGroup: true, before: "4102", count: 1 });
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0].imageUrl).toBeUndefined();
    expect(result.messages[0].media_type).toBe(5);
  });
});

describe("older page coverage", () => {
  it("refreshes mutable reactions across the whole stale page without moving its cursor", async () => {
    useFrozenClock();
    try {
      const history = makeHistory(5);
      seed(history.map(message => message.id));
      const range = { minOrd: BigInt(1001), maxOrd: BigInt(1005), reachedStart: true };
      mergeRange(SESSION.accountId, KEY, range);
      advanceClock(6 * 60_000);
      const upstream = installUpstream(history.map(raw => ({
        ...raw, attitude_info: { attitudes: [{ name: "good", count: 3 }] },
      })));
      const params = { id: "101", isGroup: true, before: "1005", count: 3 };
      const [first, concurrent] = await Promise.all([readMessages(SESSION, params), readMessages(SESSION, params)]);
      expect(first).toEqual(concurrent);
      expect(first.nextCursor).toBe("1002");
      expect(first.hasMore).toBe(true);
      expect(ids(first.messages)).toEqual(["1002", "1003", "1004"]);
      expect(first.messages.map(message => message.reactions)).toEqual(
        Array.from({ length: 3 }, () => [{ name: "good", count: 3 }])
      );
      await readMessages(SESSION, params);
      expect(upstream.messageCalls()).toHaveLength(1);
      expect(upstream.messageCalls()[0].searchParams.get("max_mid")).toBe(params.before);
      expect(listRanges(SESSION.accountId, KEY)).toEqual([range]);

      advanceClock(6 * 60_000);
      installUpstream(history);
      const cleared = await readMessages(SESSION, params);
      expect(cleared.messages.every(message => !message.reactions?.length)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("serves stale metadata and backs off across older pages after an upstream failure", async () => {
    useFrozenClock();
    try {
      const history = makeHistory(5);
      seed(history.map(message => message.id));
      mergeRange(SESSION.accountId, KEY, { minOrd: BigInt(1001), maxOrd: BigInt(1005), reachedStart: true });
      advanceClock(6 * 60_000);
      const offline = installUpstream([], { status: 429 });
      const params = { id: "101", isGroup: true, before: "1005", count: 2 };
      const first = await readMessages(SESSION, params);
      const next = await readMessages(SESSION, { ...params, before: first.nextCursor });
      expect(first.upstream.status).toBe("unreachable");
      expect(next.upstream.status).toBe("unreachable");
      expect(ids(next.messages)).toEqual(["1001", "1002"]);
      expect(offline.messageCalls()).toHaveLength(1);
      advanceClock(31_000);
      const restored = installUpstream(history);
      expect((await readMessages(SESSION, params)).upstream.status).toBe("ok");
      expect(restored.messageCalls()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("serves from the store when the covering interval already holds enough rows below the cursor", async () => {
    const upstream = installUpstream(makeHistory(10));
    seed(["1001", "1002", "1003", "1004", "1005", "1006", "1007", "1008", "1009", "1010"]);
    mergeRange(SESSION.accountId, KEY, { minOrd: BigInt(1001), maxOrd: BigInt(1010), reachedStart: false });

    const covered = await readMessages(SESSION, { id: "101", isGroup: true, before: "1006", count: 3 });
    expect(ids(covered.messages)).toEqual(["1003", "1004", "1005"]);
    expect(covered.hasMore).toBe(true);
    expect(covered.nextCursor).toBe("1003");
    expect(upstream.messageCalls()).toHaveLength(0);

    // Only two rows sit below 1003 inside the interval, so a five-row page is not covered.
    await readMessages(SESSION, { id: "101", isGroup: true, before: "1003", count: 5 });
    expect(upstream.messageCalls()).toHaveLength(1);
  });

  it("stops asking upstream once the interval is marked as the conversation start", async () => {
    const upstream = installUpstream(makeHistory(10));
    seed(["1001", "1002", "1003"]);
    mergeRange(SESSION.accountId, KEY, { minOrd: BigInt(1001), maxOrd: BigInt(1003), reachedStart: true });

    const result = await readMessages(SESSION, { id: "101", isGroup: true, before: "1002", count: 10 });
    expect(ids(result.messages)).toEqual(["1001"]);
    expect(result.hasMore).toBe(false);
    expect(upstream.messageCalls()).toHaveLength(0);
  });

  it("never lets an unknown cursor become a covered upper bound", async () => {
    useFrozenClock();
    try {
      const history = makeHistory(10);
      const upstream = installUpstream(history);

      await readMessages(SESSION, { id: "101", isGroup: true, before: null, count: 5 });
      await settleBackfillsForTests();
      expect(listRanges(SESSION.accountId, KEY)).toEqual([
        { minOrd: BigInt(1001), maxOrd: BigInt(1010), reachedStart: false },
      ]);

      // A cursor the store has never seen must not pin the interval to it.
      await readMessages(SESSION, {
        id: "101",
        isGroup: true,
        before: "9000000000000000000",
        count: 5,
      });
      const ranges = listRanges(SESSION.accountId, KEY);
      expect(ranges.every((range) => range.maxOrd <= BigInt(1010))).toBe(true);

      // Upstream then moves 50 messages ahead, leaving a real hole at 1011..1050.
      history.push(...makeHistory(50, 11));
      advanceClock(5000);
      const latest = await readMessages(SESSION, { id: "101", isGroup: true, before: null, count: 5 });
      expect(ids(latest.messages)).toEqual(["1056", "1057", "1058", "1059", "1060"]);
      await settleBackfillsForTests();

      // Two disjoint intervals: the hole the capped walk left behind is recorded as a hole.
      const afterBackfill = listRanges(SESSION.accountId, KEY);
      expect(afterBackfill).toHaveLength(2);
      expect(afterBackfill[0]).toEqual({
        minOrd: BigInt(1001),
        maxOrd: BigInt(1010),
        reachedStart: false,
      });
      expect(afterBackfill[1]).toEqual({
        minOrd: BigInt(1036),
        maxOrd: BigInt(1060),
        reachedStart: false,
      });

      // Paging to the bottom of the upper interval reaches upstream instead of jumping the hole.
      const callsBeforeGap = upstream.messageCalls().length;
      const gap = await readMessages(SESSION, { id: "101", isGroup: true, before: "1036", count: 5 });
      expect(upstream.messageCalls().length).toBeGreaterThan(callsBeforeGap);
      // Clamped at the interval boundary: 1010 sits below the remaining hole and must not be
      // served next to 1032 as if the two were adjacent.
      expect(ids(gap.messages)).toEqual(["1032", "1033", "1034", "1035"]);
      expect(gap.nextCursor).toBe("1032");
      expect(gap.hasMore).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("pages across a hole without skipping messages", async () => {
    useFrozenClock();
    try {
      const history = makeHistory(10);
      const upstream = installUpstream(history);

      // Build two disjoint intervals with a real hole at 1011..1035 between them.
      await readMessages(SESSION, { id: "101", isGroup: true, before: null, count: 5 });
      await settleBackfillsForTests();
      history.push(...makeHistory(50, 11));
      advanceClock(5000);
      await readMessages(SESSION, { id: "101", isGroup: true, before: null, count: 5 });
      await settleBackfillsForTests();
      expect(listRanges(SESSION.accountId, KEY)).toHaveLength(2);

      // The `weibo-im messages --all` loop: follow nextCursor until hasMore goes false.
      const callsAtLoopStart = upstream.messageCalls().length;
      const collected: string[] = [];
      let cursor: string | null = null;
      let hasMore = true;
      let pages = 0;
      while (hasMore && pages < 40) {
        const page: ReadMessagesResult = await readMessages(SESSION, {
          id: "101",
          isGroup: true,
          before: cursor,
          count: 5,
        });
        await settleBackfillsForTests();
        collected.unshift(...ids(page.messages));
        hasMore = page.hasMore;
        cursor = page.nextCursor;
        pages += 1;
        if (cursor === null) {
          break;
        }
      }

      expect(hasMore).toBe(false);
      // Every message, in order, with nothing skipped across the former hole.
      expect(collected).toEqual(makeHistory(60).map((message) => message.id));
      expect(new Set(collected).size).toBe(collected.length);

      // The loop really went upstream for the missing segment rather than paging over it.
      const holeRequests = upstream
        .messageCalls()
        .slice(callsAtLoopStart)
        .filter((url) => {
          const maxMid = url.searchParams.get("max_mid");
          return maxMid !== null && BigInt(maxMid) > BigInt(1010) && BigInt(maxMid) <= BigInt(1036);
        });
      expect(holeRequests.length).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a cursor beyond the 64-bit ordering range", async () => {
    installUpstream(makeHistory(3));
    await expect(
      readMessages(SESSION, { id: "101", isGroup: true, before: "9223372036854775808", count: 5 })
    ).rejects.toMatchObject({ errorCode: "INVALID_PARAMS", statusCode: 400 });
  });
});

describe("asynchronous backfill", () => {
  it("closes the gap after a disjoint latest page and stops at the conversation start", async () => {
    const upstream = installUpstream(makeHistory(10));

    const result = await readMessages(SESSION, { id: "101", isGroup: true, before: null, count: 5 });
    expect(ids(result.messages)).toEqual(["1006", "1007", "1008", "1009", "1010"]);
    // The response does not wait for the backfill.
    expect(countMessages(SESSION.accountId, KEY)).toBe(5);

    await settleBackfillsForTests();

    expect(countMessages(SESSION.accountId, KEY)).toBe(10);
    expect(listRanges(SESSION.accountId, KEY)).toEqual([
      { minOrd: BigInt(1001), maxOrd: BigInt(1010), reachedStart: false },
    ]);
    // Latest page plus two backfill pages; the walk stops as soon as upstream returns a short page.
    expect(upstream.messageCalls()).toHaveLength(3);
  });

  it("does not backfill when the latest page overlaps history the store already has", async () => {
    const upstream = installUpstream(makeHistory(10));
    seed(["1004", "1005", "1006", "1007", "1008"]);
    mergeRange(SESSION.accountId, KEY, { minOrd: BigInt(1004), maxOrd: BigInt(1008), reachedStart: false });

    await readMessages(SESSION, { id: "101", isGroup: true, before: null, count: 5 });
    await settleBackfillsForTests();

    expect(upstream.messageCalls()).toHaveLength(1);
    expect(listRanges(SESSION.accountId, KEY)).toEqual([
      { minOrd: BigInt(1004), maxOrd: BigInt(1010), reachedStart: false },
    ]);
  });

  it("caps the walk at five pages", async () => {
    const upstream = installUpstream(makeHistory(60));

    await readMessages(SESSION, { id: "101", isGroup: true, before: null, count: 5 });
    await settleBackfillsForTests();

    expect(upstream.messageCalls()).toHaveLength(6);
    expect(countMessages(SESSION.accountId, KEY)).toBeLessThan(60);
  });
});

describe("sync freshness", () => {
  /**
   * The TTL clock is memory-only by design, so a relaunched app reported `fetchedAt: null` while
   * serving rows that were hours old — the reader had no way to tell how stale the view was, which
   * is the gap that made S-52 invisible. `sync_state` is the durable answer.
   */
  it("still reports when it last synced after a restart", async () => {
    installUpstream(makeHistory(3));
    const before = await readMessages(SESSION, { id: "101", isGroup: true, before: null, count: 20 });
    expect(before.upstream.fetchedAt).not.toBeNull();

    // Exactly what a restart does: the process-wide clock is gone, the database file is not.
    storeGlobals().lastFetchMs.clear();
    // A successful refresh can replace the persisted timestamp across a second boundary.
    advanceClock(5000);
    installUpstream(makeHistory(3), { status: 503 });

    const after = await readMessages(SESSION, { id: "101", isGroup: true, before: null, count: 20 });
    expect(after.upstream.status).toBe("unreachable");
    expect(after.upstream.fetchedAt).toBe(before.upstream.fetchedAt);
  });

  it("keeps reporting the last sync while upstream is failing", async () => {
    installUpstream(makeHistory(3));
    const healthy = await readMessages(SESSION, { id: "101", isGroup: true, before: null, count: 20 });
    advanceClock(5000);
    installUpstream(makeHistory(3), { status: 503 });

    const degraded = await readMessages(SESSION, { id: "101", isGroup: true, before: null, count: 20 });
    expect(degraded.upstream.status).toBe("unreachable");
    // The staleness the banner renders: still the last success, not the failed attempt.
    expect(degraded.upstream.fetchedAt).toBe(healthy.upstream.fetchedAt);
  });
});

describe("upstream failure branches", () => {
  it("returns 401-shaped errors when nothing is stored locally", async () => {
    installUpstream(makeHistory(3), { status: 401 });
    await expect(
      readMessages(SESSION, { id: "101", isGroup: true, before: null, count: 20 })
    ).rejects.toMatchObject({ errorCode: "SESSION_EXPIRED", statusCode: 401 });
  });

  it("serves stored history and marks the upstream unreachable when the session expires", async () => {
    seed(["1001", "1002"]);
    mergeRange(SESSION.accountId, KEY, { minOrd: BigInt(1001), maxOrd: BigInt(1002), reachedStart: false });
    installUpstream(makeHistory(3), { status: 401 });

    const result = await readMessages(SESSION, { id: "101", isGroup: true, before: null, count: 20 });
    expect(ids(result.messages)).toEqual(["1001", "1002"]);
    expect(result.upstream.status).toBe("unreachable");
    expect(result.upstream.error?.code).toBe("SESSION_EXPIRED");
  });

  /*
   * S-52: Weibo answers an expired web session with HTTP 200 and `error_code: 21301`, so the
   * status code says nothing. The code table is the only place that distinction can be made, and
   * 21301 was missing from it — a dead session was reported as a generic business error, which
   * suppressed the re-login prompt and made the app look merely offline for hours.
   */
  it("classifies a 21301 business error as an expired session", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ error_code: 21301, error: "auth failed" }))
    );
    await expect(
      readMessages(SESSION, { id: "101", isGroup: true, before: null, count: 20 })
    ).rejects.toMatchObject({ errorCode: "SESSION_EXPIRED", statusCode: 401 });
  });

  it("surfaces a masked 21301 as SESSION_EXPIRED once local rows exist", async () => {
    seed(["1001"]);
    mergeRange(SESSION.accountId, KEY, { minOrd: BigInt(1001), maxOrd: BigInt(1001), reachedStart: false });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ error_code: 21301, error: "auth failed" }))
    );

    const result = await readMessages(SESSION, { id: "101", isGroup: true, before: null, count: 20 });
    // Served from the store, exactly as ADR-0003 requires — but now saying *why*, which is what
    // lets the client offer a login button instead of "temporarily unreachable".
    expect(ids(result.messages)).toEqual(["1001"]);
    expect(result.upstream.status).toBe("unreachable");
    expect(result.upstream.error?.code).toBe("SESSION_EXPIRED");
  });

  it("reports any other upstream failure the same way once local rows exist", async () => {
    seed(["1001"]);
    mergeRange(SESSION.accountId, KEY, { minOrd: BigInt(1001), maxOrd: BigInt(1001), reachedStart: false });
    installUpstream(makeHistory(3), { status: 503 });

    const result = await readMessages(SESSION, { id: "101", isGroup: true, before: null, count: 20 });
    expect(result.upstream.status).toBe("unreachable");
    expect(result.upstream.error?.code).toBe("UPSTREAM_ERROR");
    expect(ids(result.messages)).toEqual(["1001"]);
  });
});

describe("recall handling across reads", () => {
  it("restores the captured body under the recall tombstone", async () => {
    useFrozenClock();
    try {
      const original = makeHistory(1).map(m => ({ ...m, media_type: 5, fids: ["98765"] }));
      const upstream = installUpstream(original);
      await readMessages(SESSION, { id: "101", isGroup: true, before: null, count: 20 });
      expect(upstream.messageCalls()).toHaveLength(1);

      // Past the 2 second TTL the same identity comes back as a recall.
      advanceClock(5000);
      const tombstones = makeHistory(2).map(m => ({ ...m, content: "对方撤回了一条消息", type: 344, recall_status: 1 }));
      installUpstream(tombstones);

      const result = await readMessages(SESSION, { id: "101", isGroup: true, before: null, count: 20 });
      expect(result.messages[0].isRecalled).toBe(true);
      expect(result.messages[0].content).toBe("message-1001");
      const dated = cachedHistory(SESSION, { id: "101", isGroup: true }, 1700000001, 1700000002);
      expect(dated.messages).toMatchObject([{ isRecalled: true, content: "message-1001" }]);
      expect(result.messages[0]).toMatchObject({ hasRecallArchive: true, media_type: 5, fids: ["98765"], isSelf: true });
      expect(result.messages[1]).toMatchObject({ hasRecallArchive: false, recallNotice: "对方撤回了一条消息" });
      expect(
        searchMessages(SESSION, { query: "message-1001", conversationKey: null, count: 10 })
      ).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("cached quote previews", () => {
  it("loads each missing ID once in the same batch and reuses sources from the current page", async () => {
    const [one, two, three, four, five] = makeHistory(5, 10);
    seed(["1001", "1002"]);
    const history = [
      { ...one, source_msg_id: "1001" }, { ...two, source_msg_id: "1002" },
      { ...three, source_msg_id: "1001" }, { ...four, source_msg_id: one.id },
      { ...five, source_msg_id: "1003" },
    ];
    installUpstream(history);
    const load = vi.spyOn(messageStore, "storedMessagesById");
    const { newMessages } = await readLatestMessages(SESSION, { id: "101", isGroup: true });
    expect(newMessages.map(message => message.quote?.text))
      .toEqual(["message-1001", "message-1002", "message-1001", one.content, "原消息"]);
    expect(newMessages[3].quote?.parent).toEqual(newMessages[0].quote);
    expect(load).toHaveBeenCalledExactlyOnceWith(SESSION.accountId, KEY, ["1001", "1002", "1003"]);
  });

  it.each([true, false])("completes chains outside the page without upstream probes (group=%s)", async isGroup => {
    const key = isGroup ? KEY : "dm:101";
    const parent = { ...makeHistory(1, 2)[0], sender_screen_name: "乙", source_msg_id: "1001" };
    const original = { ...makeHistory(1)[0], sender_screen_name: "甲" };
    const reply = { ...makeHistory(1, 4)[0], source_msg_id: parent.id };
    const upstream = installUpstream([original, parent, reply]);
    const params = { id: "101", isGroup, before: null };
    await readMessages(SESSION, { ...params, count: 20 });
    const expected = {
      id: parent.id, sender: "乙", text: parent.content,
      parent: { id: original.id, sender: "甲", text: original.content },
    };
    const page = await readMessages(SESSION, { ...params, count: 1 });
    expect(page.messages).toHaveLength(1);
    expect(page.messages[0].quote).toEqual(expected);
    const timeline = await readTimeline(SESSION, key, reply.id, "around", new AbortController().signal);
    expect(timeline?.messages.find(message => message.id === reply.id)?.quote).toEqual(expected);
    const dated = cachedHistory(SESSION, params, reply.time, reply.time + 1);
    expect(dated.messages).toHaveLength(1);
    expect(dated.messages[0].quote).toEqual(expected);
    expect(upstream.calls).toHaveLength(1);
  });

  it("does not expose another account, conversation or the archive behind a recall", async () => {
    const [original, reply] = makeHistory(2);
    const upstream = installUpstream([original]);
    await readLatestMessages({ ...SESSION, accountId: "uid:9002" }, { id: "101", isGroup: true });
    await readLatestMessages(SESSION, { id: "101", isGroup: false });
    seed([reply.id], { quoteSourceId: original.id });
    const read = async () => (await readQuoteRecord(SESSION, KEY, reply.id, false))[0].quote;
    expect(await read()).toEqual({ id: original.id, sender: "", text: "原消息", placeholder: true });
    seed([original.id]);
    expect(await read()).toEqual({ id: original.id, sender: "", text: original.content });
    seed([original.id], { isRecalled: true, rawJson: JSON.stringify({ ...original, type: 344 }) });
    expect(await read()).toEqual({ id: original.id, sender: "", text: "[消息已撤回]" });
    expect(upstream.calls).toHaveLength(2);
  });

  it("keeps an embedded excerpt and does not graft a conflicting cached chain onto it", async () => {
    seed(["1001"]);
    seed(["1002"], { quoteSourceId: "1001" });
    seed(["1003"], { rawJson: JSON.stringify({
      id: "1003", content: "reply", source_msg: { id: "1002", content: "embedded text" },
    }) });
    expect((await readQuoteRecord(SESSION, KEY, "1003", false))[0].quote)
      .toEqual({ id: "1002", sender: "", text: "embedded text" });
  });

  it("bounds cached chains and stops at a repeated ID", async () => {
    seed(["1001"], { quoteSourceId: "1002" });
    seed(["1002"], { quoteSourceId: "1001" });
    expect((await readQuoteRecord(SESSION, KEY, "1002", false))[0].quote)
      .toEqual({ id: "1001", sender: "", text: "message-1001" });
    const head = 1003 + MAX_QUOTE_DEPTH;
    for (let id = 1003; id <= head; id++) seed([String(id)], { quoteSourceId: String(id - 1) });
    let quote = (await readQuoteRecord(SESSION, KEY, String(head), false))[0].quote;
    for (let depth = 1; depth <= MAX_QUOTE_DEPTH; depth++) {
      expect(quote?.id).toBe(String(head - depth));
      quote = quote?.parent;
    }
    expect(quote).toBeUndefined();
  });
});

describe("contacts read-through", () => {
  const contactRecord = (id: string, type: number, unread: number) => ({
    user: { id, type, name: `contact-${id}`, screen_name: `contact-${id}`, profile_image_url: "" },
    message: { id: `9${id}`, mid: `9${id}`, content: "最新一条", time: 1700000500, from_uid: Number(id) },
    unread_count: unread,
  });

  it.each([true, false])("keeps a native quote ID across history refreshes (history first: %s)", async historyFirst => {
    useFrozenClock();
    try {
      const reply = { ...makeHistory(1, 4)[0], content: "「same」\n- - - - - - - - - - - - - - -\nreply" };
      const group = contactRecord("101", 2, 0);
      const target = { id: "101", isGroup: true };
      installUpstream([reply], { contacts: [{ ...group, message: { ...reply, group_chat_xinfo: { source_mid: 1002 } } }] });
      if (historyFirst) await readLatestMessages(SESSION, target);
      await readContacts(SESSION);
      advanceClock(5000);
      const result = await readLatestMessages(SESSION, target);
      expect(result.newMessages[0]).toMatchObject({ id: reply.id, content: "reply", quote: { id: "1002", text: "same" } });
    } finally { vi.useRealTimers(); }
  });

  it("keeps a nested web excerpt unlinked when exact history returns both messages without a source ID", async () => {
    const divider = "\n- - - - - - - - - - - - - - -\n";
    const [first, next] = makeHistory(2);
    const annotations = { send_from: "webchat", webchat: 1, clientid: "shared-test-client" };
    const original = { ...first, annotations, content: "「@Sam:earlier note」" + divider + "blue folder" };
    const reply = { ...next, annotations, content: "「@Alex:" + original.content + "」" + divider + "on the shelf" };
    const upstream = installUpstream([original, reply]);

    const page = await readQuoteRecord(SESSION, KEY, reply.id, true);
    expect(page.find(row => row.id === original.id)?.content).toBe("blue folder");
    const expected = { sender: "Alex", text: "blue folder", parent: { sender: "Sam", text: "earlier note" } };
    expect(page.find(row => row.id === reply.id)?.quote).toEqual(expected);
    const cached = await readQuoteRecord(SESSION, KEY, reply.id, false);
    expect(cached.find(row => row.id === reply.id)?.quote).toEqual(expected);
    expect(upstream.messageCalls()).toHaveLength(1);
  });

  it("retains the relation from an incomplete media summary across replacement and a database reopen", async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "quote-store-"));
    vi.stubEnv("WEIBO_IM_DB", path.join(temp, "messages.sqlite"));
    resetStoreForTests();
    useFrozenClock();
    try {
      const reply = makeHistory(1, 4)[0];
      const group = contactRecord("101", 2, 0);
      installUpstream([], { contacts: [{ ...group, message: {
        ...reply, media_type: 1, content: "[图片]", annotations: { source_msg_id: "1002" },
      } }] });
      await readContacts(SESSION);
      expect(countMessages(SESSION.accountId, KEY)).toBe(0);
      advanceClock(4000);
      installUpstream([], { contacts: [group] });
      await readContacts(SESSION);
      resetStoreForTests();
      installUpstream([reply]);
      const record = await readQuoteRecord(SESSION, KEY, reply.id, true);
      expect(record.find(message => message.id === reply.id)?.quote?.id).toBe("1002");
      expect(await readQuoteRecord(SESSION, "dm:101", reply.id, false)).toEqual([]);
      expect(await readQuoteRecord({ ...SESSION, accountId: "uid:9002" }, KEY, reply.id, false)).toEqual([]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      resetStoreForTests();
      fs.rmSync(temp, { recursive: true });
    }
  });

  it("archives the group snapshot before the first history read, including a same-ID recall", async () => {
    useFrozenClock();
    const group = contactRecord("101", 2, 4);
    const original = { ...makeHistory(1)[0], content: "observed before opening" };
    const recall = { ...original, content: "对方撤回了一条消息", type: 344, recall_status: 1 };
    const observe = async (message: typeof original) => {
      advanceClock(4000);
      installUpstream([recall], { contacts: [{ ...group, message }] });
      return readContacts(SESSION);
    };
    try {
      await observe(original);
      const recalledContact = { ...original, content: "成员甲 撤回了一条消息", group_chat_message_type: 344, sub_type: 101, recall_status: 0 };
      expect((await observe(recalledContact)).contacts[0]).toMatchObject({ unread_count: 4, message: { kind: "recalled" } });
      expect(getDatabase().prepare("select is_recalled from messages where account_id=? and conversation_key=? and message_id=?")
        .get(SESSION.accountId, KEY, original.id)?.is_recalled).toBe(1);
      await observe(original); // a delayed summary must not undo the withdrawal
      const result = await readLatestMessages(SESSION, { id: "101", isGroup: true });
      expect(result.newMessages).toHaveLength(1);
      expect(result.newMessages[0]).toMatchObject({ id: original.id, content: original.content,
        hasRecallArchive: true, kind: "recalled", recallNotice: recall.content });
    } finally { vi.useRealTimers(); }
  });

  it.each(["tombstone", "omitted"])("keeps a DM seen only in the sidebar when first opened after withdrawal (%s)", async outcome => {
    useFrozenClock();
    const person = contactRecord("303", 1, 1);
    const original = { ...makeHistory(1)[0], content: "你看看", from_uid: 303 };
    // WebIM kept the original ID and returned this envelope to the recipient in both endpoints.
    const withdrawn = { ...original, content: "", text: "对方撤回了一条消息", dm_type: 9, sub_type: 0, recall_status: 0 };
    try {
      installUpstream([], { contacts: [contactRecord("101", 2, 0), { ...person, message: original }] });
      expect((await readContacts(SESSION)).contacts[1].message.content).toBe(original.content);
      advanceClock(5000);
      installUpstream(outcome === "omitted" ? [] : [withdrawn]);
      const opened = await readLatestMessages(SESSION, { id: "303", isGroup: false });
      expect(opened.newMessages).toHaveLength(1);
      expect(opened.newMessages[0]).toMatchObject({ id: original.id, content: original.content });
      if (outcome === "tombstone") expect(opened.newMessages[0]).toMatchObject({ kind: "recalled", hasRecallArchive: true });
      else expect(opened.newMessages[0].kind).toBe("chat");
    } finally { vi.useRealTimers(); }
  });

  it("archives an unread DM preview without opening its history in the background", async () => {
    const archive = new GroupArchive();
    const person = contactRecord("303", 1, 1);
    const original = makeHistory(1)[0];
    const upstream = installUpstream([original], { contacts: [{ ...person, message: original }] });
    expect(await archive.refresh(SESSION, () => true)).toBe(true);
    expect(countMessages(SESSION.accountId, "dm:303")).toBe(1);
    expect(upstream.messageCalls()).toHaveLength(0);
  });

  it("collects a burst across pages in a muted background group without marking it read", async () => {
    useFrozenClock();
    const archive = new GroupArchive();
    const group = contactRecord("101", 2, 0);
    const observe = async (history: RawUpstreamMessage[]) => {
      advanceClock(5000);
      const upstream = installUpstream(history, { contacts: [{
        ...group, user: { ...group.user, remindSetting: 1 }, message: history[history.length - 1],
      }] });
      expect(await archive.refresh(SESSION, () => true)).toBe(true);
      return upstream.calls;
    };
    try {
      const history = makeHistory(65);
      await observe(history.slice(0, 1));
      const calls = [...await observe(history), ...await observe(history)];
      expect(calls.filter(url => url.pathname.includes("query_messages"))).toHaveLength(2);
      expect(calls.every(url => /contacts|query_messages/.test(url.pathname))).toBe(true);
      const archived = getDatabase().prepare("select count(*) as n from messages where account_id=? and conversation_key=?").get(SESSION.accountId, KEY);
      expect(archived?.n).toBe(65);
      expect((await observe(history)).some(url => url.pathname.includes("query_messages"))).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it("marks unread mentions only when the latest message targets this account", async () => {
    const ordinary = contactRecord("101", 1, 0);
    const email = contactRecord("102", 2, 1);
    const read = contactRecord("103", 2, 0);
    const mentioned = contactRecord("104", 2, 1);
    installUpstream([], { contacts: [
      { ...ordinary, message: { ...ordinary.message, text: "@another-user" } },
      { ...email, message: { ...email.message, text: "team@example.org" } },
      { ...read, message: { ...read.message, group_chat_xinfo: { at: 1 } } },
      { ...mentioned, message: { ...mentioned.message, group_chat_xinfo: { at: 1 } } },
    ] });

    const result = await readContacts(SESSION);
    expect(result.contacts.map(contact => contact.hasMention)).toEqual([false, false, false, true]);
  });

  it("keeps the flat sender name on group previews without an embedded sender", async () => {
    const group = contactRecord("102", 2, 0);
    installUpstream([], { contacts: [{
      ...group, message: { ...group.message, sender_screen_name: "Example Member" },
    }] });

    const result = await readContacts(SESSION);
    expect(result.contacts[0].message.sender_screen_name).toBe("Example Member");
  });

  it("keeps private and group chats in order when a virtual folder shares a private chat ID", async () => {
    const legacy = contactRecord("404", 1, 0);
    installUpstream([], { contacts: [
      contactRecord("303", 1, 4),
      contactRecord("303", 13, 99),
      contactRecord("101", 2, 2),
      { ...legacy, user: { id: legacy.user.id } },
    ] });

    const { contacts } = await readContacts(SESSION);
    expect(contacts.map(({ user, unread_count }) => [user.id, user.type, unread_count])).toEqual([
      ["303", 1, 4], ["101", 2, 2], ["404", 1, 0],
    ]);
  });

  it("skips unsupported contacts in a cached snapshot when upstream is unavailable", async () => {
    const cached = [contactRecord("303", 13, 99), contactRecord("101", 2, 2)];
    replaceContactsSnapshot(SESSION.accountId, cached.map((contact, position) => ({
      conversationKey: position === 0 ? "dm:303" : "group:101",
      rawJson: JSON.stringify(contact), unreadCount: contact.unread_count,
      position, lastMessageId: null, lastMessageOrd: null,
    })), 100);
    installUpstream([], { status: 503 });

    const result = await readContacts(SESSION);
    expect(result.upstream).toMatchObject({ status: "unreachable", fetchedAt: null });
    expect(result.contacts.map(contact => contact.user.id)).toEqual(["101"]);
  });

  it("serves an empty snapshot after reopening the SQLite file", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "contacts-restart-"));
    vi.stubEnv("WEIBO_IM_DB", path.join(directory, "store.sqlite"));
    try {
      resetStoreForTests();
      installUpstream([], { contacts: [contactRecord("101", 12, 3)] });
      const { upstream: { fetchedAt } } = await readContacts(SESSION);
      expect(fetchedAt).toEqual(expect.any(Number));

      resetStoreForTests();
      const outage = installUpstream([], { status: 503 });
      expect(await readContacts(SESSION)).toMatchObject({
        contacts: [], upstream: { status: "unreachable", fetchedAt, error: { code: "UPSTREAM_ERROR" } },
      });
      expect(outage.calls).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
      resetStoreForTests();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rolls back a replacement when its sync marker fails and retries immediately", async () => {
    useFrozenClock();
    try {
      installUpstream([], { contacts: [contactRecord("303", 1, 4)] });
      const original = await readContacts(SESSION);
      const scope = `contacts:${SESSION.accountId}`;
      advanceClock(4000);
      getDatabase().exec(`create temp trigger reject_sync before insert on sync_state
        begin select raise(abort, 'sync write failed'); end`);
      const replacement = installUpstream([], { contacts: [contactRecord("101", 2, 2)] });
      await expect(readContacts(SESSION)).rejects.toThrow("sync write failed");
      expect(listStoredContacts(SESSION.accountId).map(row => row.conversationKey)).toEqual(["dm:303"]);
      expect(countMessages(SESSION.accountId, "group:101")).toBe(0);
      expect(readSyncState(scope)).toBe(original.upstream.fetchedAt);

      getDatabase().exec("drop trigger reject_sync");
      expect((await readContacts(SESSION)).contacts.map(contact => contact.user.id)).toEqual(["101"]);
      expect(replacement.calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("mirrors the latest snapshot and drops conversations it no longer contains", async () => {
    useFrozenClock();
    try {
      const upstream = installUpstream([], {
        contacts: [contactRecord("101", 2, 3), contactRecord("303", 1, 1)],
      });

      const first = await readContacts(SESSION);
      // Snapshot order, not message recency: 101 came first upstream even though 303 is newer.
      expect(first.contacts.map((contact) => String(contact.user.id))).toEqual(["101", "303"]);
      expect(first.upstream.status).toBe("ok");
      expect(upstream.calls).toHaveLength(1);

      // Inside the 3 second TTL the store answers without touching upstream.
      await readContacts(SESSION);
      expect(upstream.calls).toHaveLength(1);

      advanceClock(4000);
      installUpstream([], { contacts: [contactRecord("101", 2, 9)] });

      const second = await readContacts(SESSION);
      expect(second.contacts.map((contact) => String(contact.user.id))).toEqual(["101"]);
      expect(second.contacts[0].unread_count).toBe(9);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps serving the mirror and flags the upstream when the refresh fails", async () => {
    useFrozenClock();
    try {
      installUpstream([], { contacts: [contactRecord("101", 2, 3)] });
      await readContacts(SESSION);

      advanceClock(4000);
      installUpstream([], { status: 503 });

      const result = await readContacts(SESSION);
      expect(result.contacts).toHaveLength(1);
      expect(result.upstream.status).toBe("unreachable");
      expect(result.upstream.error?.code).toBe("UPSTREAM_ERROR");
    } finally {
      vi.useRealTimers();
    }
  });

  it("classifies WebIM HTTP-200 error 21301 as expired with and without a local mirror", async () => {
    const expiredResponse = () => new Response(JSON.stringify({
      error_code: 21301, error: "Auth failed, Cookie expires or invalid.",
    }), { status: 200 });
    vi.stubGlobal("fetch", vi.fn(async () => expiredResponse()));
    await expect(readContacts(SESSION)).rejects.toMatchObject({ errorCode: "SESSION_EXPIRED", statusCode: 401 });
    useFrozenClock();
    try {
      installUpstream([], { contacts: [contactRecord("101", 2, 3)] });
      await readContacts(SESSION);
      advanceClock(4000);
      vi.stubGlobal("fetch", vi.fn(async () => expiredResponse()));
      const result = await readContacts(SESSION);
      expect(result.contacts).toHaveLength(1);
      expect(result.upstream).toMatchObject({ status: "unreachable", error: { code: "SESSION_EXPIRED" } });
    } finally { vi.useRealTimers(); }
  });

  it("propagates the failure when the mirror is still empty", async () => {
    installUpstream([], { status: 503 });
    await expect(readContacts(SESSION)).rejects.toMatchObject({ errorCode: "UPSTREAM_ERROR" });
  });
});

it("resumes an interrupted gap despite an overlapping fresh head", async () => {
  seed(["1001"]);
  mergeRange(SESSION.accountId, KEY, { minOrd: BigInt(1001), maxOrd: BigInt(1001), reachedStart: false });
  const params = { id: "101", isGroup: true, before: null, count: 5 };
  const history = makeHistory(15);
  installUpstream(history);
  vi.mocked(fetch).mockImplementationOnce(async () => Response.json({ messages: history.slice(-5) }))
    .mockRejectedValueOnce(new Error("offline"));
  await readMessages(SESSION, params);
  await settleBackfillsForTests();
  expect(listRanges(SESSION.accountId, KEY)).toHaveLength(2);
  storeGlobals().lastFetchMs.clear();
  await readMessages(SESSION, params);
  await settleBackfillsForTests();
  expect(countMessages(SESSION.accountId, KEY)).toBe(15);
});

describe("history evidence", () => {
  const group = { id: "101", isGroup: true };
  const direct = { ...group, isGroup: false };
  const start = 1700000000;

  it("crosses the entire start second, excludes end, and keeps cache reads local", async () => {
    const history = makeHistory(24).map((row, i) => ({
      ...row, time: start + (i === 0 ? -1 : i === 23 ? 1 : 0),
    }));
    const upstream = installUpstream(history);
    const result = await traceHistory(SESSION, direct, start);
    expect(result).toMatchObject({ coverage: "unknown", stop: "crossed" });
    expect(upstream.calls.map(url => url.searchParams.get("max_id"))).toEqual(["0", "1005"]);
    expect(ids(cachedHistory(SESSION, direct, start, start + 1).messages)).toEqual(ids(history.slice(1, -1)));
    expect(cachedHistory(SESSION, group, start, start + 1).messages).toEqual([]);
    expect(cachedHistory({ ...SESSION, accountId: "uid:2" }, direct, start, start + 1).messages).toEqual([]);
    expect(cachedHistory(SESSION, direct, start, start).messages).toEqual([]);
    expect(upstream.calls).toHaveLength(2);
  });

  it("deduplicates unordered pages and stops on repeated anchors or an empty page", async () => {
    const [a, b] = makeHistory(2);
    const upstream = installUpstream([]);
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ messages: [a,b,a] }))
      .mockResolvedValueOnce(Response.json({ messages: [a] }));
    expect(await traceHistory(SESSION, group, start)).toMatchObject({ stop: "stalled", cursor: a.id });
    expect(countMessages(SESSION.accountId, KEY)).toBe(2);
    expect(await traceHistory(SESSION, group, start)).toMatchObject({ stop: "stalled", coverage: "unknown" });
    expect(upstream.calls).toHaveLength(1);
  });

  it("rolls back page data and freshness when interval persistence fails", async () => {
    installUpstream(makeHistory(3));
    getDatabase().exec("create trigger fail_range before insert on message_ranges begin select raise(abort,'range failed'); end");
    await expect(traceHistory(SESSION, group, start)).rejects.toThrow("range failed");
    expect(countMessages(SESSION.accountId, KEY)).toBe(0);
    expect(storeGlobals().lastFetchMs.size).toBe(0);
  });

  it("resumes a pinned group burst after reopening even if newer messages arrived", async () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "history-"));
    vi.stubEnv("WEIBO_IM_DB", path.join(temp, "store.sqlite"));
    resetStoreForTests();
    try {
      const history = makeHistory(80);
      const upstream = installUpstream(history);
      await archiveGroupPage(SESSION, "101", BigInt(1001), false);
      await archiveGroupPage(SESSION, "101", BigInt(1065), false);
      resetStoreForTests();
      await archiveGroupPage(SESSION, "101", BigInt(1080), false);
      expect(upstream.calls[1].searchParams.get("max_mid")).toBe("1017");
      await archiveGroupPage(SESSION, "101", BigInt(1080), false);
      expect(countMessages(SESSION.accountId, KEY)).toBe(80);
    } finally {
      vi.unstubAllEnvs();
      resetStoreForTests();
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("prioritizes interactive reads and spaces starts per account", async () => {
    vi.useFakeTimers();
    try {
      const calls: string[] = [];
      const request = (label: string, background = false) =>
        historyRequest("account", async () => calls.push(label), background);
      const pending = Promise.all([request("first"), request("archive", true), request("visible")]);
      await vi.advanceTimersByTimeAsync(149);
      expect(calls).toEqual(["first"]);
      await vi.advanceTimersByTimeAsync(151);
      await pending;
      expect(calls).toEqual(["first", "visible", "archive"]);
    } finally { vi.useRealTimers(); }
  });

  it("stops on 429 across threads without holding a different account", async () => {
    useFrozenClock();
    try {
      const upstream = installUpstream([], { status: 429 });
      await expect(traceHistory(SESSION, group, start)).rejects.toThrow();
      await expect(traceHistory(SESSION, direct, start)).rejects.toMatchObject({ statusCode: 429 });
      expect(upstream.calls).toHaveLength(1);
      const restored = installUpstream([]);
      await traceHistory({ ...SESSION, accountId: "uid:2" }, direct, start);
      advanceClock(30001);
      await traceHistory(SESSION, direct, start);
      expect(restored.calls).toHaveLength(2);
    } finally { vi.useRealTimers(); }
  });
});

it("keeps a concurrent live snapshot separate from a date walk and ignores legacy age", async () => {
  const thread = { id: "101", isGroup: true };
  const history = makeHistory(100);
  seed(["1"], { time: 1 });
  const upstream = installUpstream(history, { contacts: [{
    user: { id: "101", type: 2, name: "test" }, message: makeHistory(1, 200)[0], unread_count: 1,
  }] });
  let resume!: () => void;
  const paused = new Promise<void>(resolve => { resume = resolve; });
  vi.mocked(fetch).mockImplementationOnce(async () => {
    await paused;
    return Response.json({ messages: history.slice(-50) });
  });
  const walk = traceHistory(SESSION, thread, 1700000020);
  await readContacts(SESSION);
  resume();
  expect(await walk).toMatchObject({ stop: "crossed", coverage: "unknown" });
  expect(upstream.messageCalls().map(url => url.searchParams.get("max_mid"))).toEqual(["1051"]);
  expect(cachedHistory(SESSION, thread, 0, 1800000000).gaps).toEqual([{ after: "1100", before: "1200" }]);
});

it("migrates old ranges to unverified cache without discarding local text", () => {
  seed(["1001", "1100"]);
  mergeRange(SESSION.accountId, KEY, { minOrd: BigInt(1001), maxOrd: BigInt(1100), reachedStart: true });
  getDatabase().exec(`
    drop trigger invalidate_history_delete;
    drop table message_ranges_v16;
    drop table history_progress;
    drop table archive_progress;
    drop index messages_by_date;
    update schema_version set version=16;
  `);
  storeGlobals().migrationVersion = 16;
  const result = cachedHistory(SESSION, { id: "101", isGroup: true }, 0, 1800000000);
  expect(result.intervals).toEqual([]);
  expect(ids(result.messages)).toEqual(["1001", "1100"]);
  expect(result.coverage).toBe("unknown");
});

it("will not advance the history window into a lower interval on a stalled page", async () => {
  seed(["1001", "1010"]);
  for (const id of [1001, 1010]) {
    mergeRange(SESSION.accountId, KEY, { minOrd: BigInt(id), maxOrd: BigInt(id), reachedStart: true });
  }
  const upstream = installUpstream(makeHistory(1, 10));
  const result = await readMessages(SESSION, { id: "101", isGroup: true, before: "1010", count: 5 });
  expect(upstream.calls).toHaveLength(1);
  expect(result.messages).toEqual([]);
  expect(result.nextCursor).toBeNull();
  expect(result.hasMore).toBe(true);
  expect(listRanges(SESSION.accountId, KEY)).toHaveLength(2);
});

describe("history scheduling at the WebIM request boundary", () => {
  it("serializes polling, scrolling, dates, quote detail, banners and archive across threads", async () => {
    vi.useFakeTimers();
    try {
      const origin = Date.now();
      const calls: [number, string | null, string | null][] = [];
      let active = 0;
      let peak = 0;
      const row = makeHistory(1)[0];
      vi.stubGlobal("fetch", async (input: string) => {
        const url = new URL(input);
        const q = url.searchParams;
        calls.push([Date.now() - origin, q.get("uid") ?? q.get("id"), q.get("count")]);
        peak = Math.max(peak, ++active);
        await new Promise(resolve => setTimeout(resolve, calls.length === 1 ? 220 : 10));
        active--;
        if (url.pathname.endsWith("/query_message.json")) return Response.json({});
        return Response.json(q.has("uid") ? { direct_messages: [row] } : { messages: [row], last_read_mid: "0" });
      });
      saveBannerFilter(SESSION.accountId, "106", { enabled: true, keys: ["known:luck"] }, emptyBannerFilter);
      const direct = { id: "101", isGroup: false };
      const pending = Promise.all([
        readLatestMessages(SESSION, direct),
        readLatestMessages(SESSION, direct),
        archiveGroupPage(SESSION, "102", BigInt(row.id), true),
        readMessages(SESSION, { id: "103", isGroup: true, before: "2000", count: 100 }),
        traceHistory(SESSION, { id: "104", isGroup: false }, row.time + 1),
        lookupQuote(SESSION, "group:105", row.id, true, true, new AbortController().signal),
        applyBannerFilters(SESSION, [{
          user: { id: "106", name: "test", type: 2, verified: false, profile_image_url: "" },
          message: normalizeMessage({ ...row }), unread_count: 1,
        }]),
      ]);
      await vi.advanceTimersByTimeAsync(1500);
      await pending;
      expect(peak).toBe(1);
      expect(calls).toEqual([
        [0, "101", "20"], [220, "103", "50"], [370, "104", "20"],
        [520, "105", "20"], [670, "105", null], [820, "102", "50"], [970, "106", "50"],
      ]);
    } finally { vi.useRealTimers(); }
  });

  it("stops queued reads on rate limits, caps exponential backoff and resets after success", async () => {
    vi.useFakeTimers();
    try {
      const origin = Date.now();
      const calls: number[] = [];
      let limited = true;
      vi.stubGlobal("fetch", async () => {
        calls.push(Date.now() - origin);
        if (!limited) return Response.json({ messages: [] });
        if (calls.length === 2) return new Response("", { status: 403 });
        if (calls.length === 3) return Response.json({ error_code: 10023 });
        return new Response("", { status: 429 });
      });
      const group = () => traceHistory(SESSION, { id: "201", isGroup: true }, 1);
      const dm = () => traceHistory(SESSION, { id: "202", isGroup: false }, 1);
      const stopped = Promise.allSettled([group(), dm(), readLatestMessages(SESSION, { id: "203", isGroup: true })]);
      await vi.advanceTimersByTimeAsync(150);
      expect((await stopped).map(result => result.status)).toEqual(["rejected", "rejected", "rejected"]);
      expect(calls).toEqual([0]);
      for (const seconds of [30, 60, 120, 240, 480, 960, 960]) {
        const last = calls.at(-1)!;
        await vi.advanceTimersByTimeAsync(last + seconds * 1000 - (Date.now() - origin) - 1);
        await expect(dm()).rejects.toMatchObject({ statusCode: 429 });
        expect(calls.at(-1)).toBe(last);
        await vi.advanceTimersByTimeAsync(1);
        if (calls.length === 7) limited = false;
        if (limited) await expect(group()).rejects.toThrow();
        else await expect(group()).resolves.toMatchObject({ stop: "stalled" });
        expect(calls.at(-1)).toBe(last + seconds * 1000);
      }
      limited = true;
      await vi.advanceTimersByTimeAsync(150);
      await expect(group()).rejects.toThrow();
      limited = false;
      await vi.advanceTimersByTimeAsync(30000);
      await expect(group()).resolves.toMatchObject({ stop: "stalled" });
      expect(calls).toHaveLength(10);
    } finally { vi.useRealTimers(); }
  });

  it("continues across three five-page budgets and a disk reopen without replaying older pages", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trace-budgets-"));
    vi.stubEnv("WEIBO_IM_DB", path.join(dir, "test.sqlite"));
    resetStoreForTests();
    vi.useFakeTimers();
    try {
      const upstream = installUpstream(makeHistory(250));
      const run = async () => {
        const pending = traceHistory(SESSION, { id: "301", isGroup: false }, 1700000010);
        await vi.advanceTimersByTimeAsync(1000);
        return pending;
      };
      expect(await run()).toMatchObject({ stop: "budget", cursor: "1155" });
      resetStoreForTests();
      expect(await run()).toMatchObject({ stop: "budget", cursor: "1060" });
      expect(await run()).toMatchObject({ stop: "crossed", cursor: "1003", coverage: "unknown" });
      expect(upstream.calls.map(url => Number(url.searchParams.get("max_id")))).toEqual([
        0, 1231, 1212, 1193, 1174,
        1155, 1136, 1117, 1098, 1079,
        1060, 1041, 1022,
      ]);
      expect(countMessages(SESSION.accountId, "dm:301")).toBe(248);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      resetStoreForTests();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
