import { historyProgress, historyStatus, recordDate, recordPage, type DateStop } from "@/server/store/history-state";
import { findRangeContaining, listRanges, getDatabase, messageOrdFromId } from "@/server/store";
import { selectHistoryDates, storedMessage, storedMessagesById } from "@/server/store/messages";
import { offlineAttachments } from "@/server/backup/history";
import type { ServerSession } from "@/server/weibo/session";
import { buildConversationKey } from "@/server/weibo/validation";
import type { ConversationKey } from "@/types/api";
import type { WeiboMessage } from "@/types/im";
import { getMessageBodyText, isImageAttachment, parseMessageContent } from "@/domain/im/message-content";
import { classifyMessage, isBroadcastNotice } from "@/domain/im/message-kind";
import { normalizeMessage, quoteSourceId, referenceId, type RawWeiboMsg } from "@/server/weibo/normalize";
import { fetchRawMessages } from "@/server/weibo/service";
import { UpstreamProtocolError } from "@/server/weibo/errors";
import {
  type MessageRange, type MessageUpsert, type StoredMessageRow,
  hasMessage, maxOrd, mergeRange, minOrd, runInTransaction, storeGlobals, upsertMessages, writeSyncState,
} from "@/server/store";
import { historyRequest, singleFlight } from "./history-queue";
import { completeQuotePreviews } from "./quote-previews";

/** query_messages.json rejects larger requests with 21297. */
export const GROUP_HISTORY_PAGE_LIMIT = 50;
const DIRECT_HISTORY_PAGE_LIMIT = 20;

type Thread = { id: string; isGroup: boolean };

/** Pure local read. Gaps are open intervals between persisted page chains. */
export function cachedHistory(session: ServerSession, thread: Thread, start: number, end: number) {
  const key = buildConversationKey(thread.id, thread.isGroup);
  const rows = selectHistoryDates(session.accountId, key, start, end);
  const evidence = historyStatus(session.accountId, key);
  return {
    messages: visibleMessageWindow(session, key, rows),
    ...evidence,
    coverage: evidence.status,
  };
}

/** Pin an unfinished walk across budgets. New arrivals are synced independently. Times are
 * advisory: max_id/max_mid offer no guarantee of monotone timestamps. */
export async function traceHistory(session: ServerSession, thread: Thread, start: number,
  options: { signal?: AbortSignal; pages?: number } = {}) {
  const pages = options.pages ?? 5;
  if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(pages) || pages < 1)
    throw new RangeError("Invalid history target");
  const key = buildConversationKey(thread.id, thread.isGroup);
  const account = session.accountId;
  const saved = historyProgress(account, key);
  const resume = saved?.target === start && saved.stop === "budget" && saved.cursor
    ? findRangeContaining(account, key, messageOrdFromId(saved.cursor)) : null;
  let cursor = resume ? String(resume.minOrd) : "0";
  for (let i = 0; i < pages; i++) {
    options.signal?.throwIfAborted();
    const before = cursor;
    const result: { stop: DateStop } = { stop: "budget" };
    await fetchAndStorePage(session, {
      ...thread, conversationKey: key, maxMid: before,
      count: thread.isGroup ? GROUP_HISTORY_PAGE_LIMIT : DIRECT_HISTORY_PAGE_LIMIT, signal: options.signal,
      commitPage(page) {
        if (page.minOrd === null) {
          result.stop = "stalled";
          return recordDate(account, key, start, before, result.stop);
        }
        const range = findRangeContaining(account, key, page.minOrd)!;
        cursor = String(range.minOrd);
        const oldest = storedMessage(account, key, cursor);
        const crossed = oldest && !oldest.summaryOnly && oldest.time > 0 && oldest.time < start;
        result.stop = crossed ? "crossed" : "budget";
        recordDate(account, key, start, cursor, result.stop);
      },
    });
    if (result.stop !== "budget") return { coverage: "unknown", stop: result.stop, cursor };
  }
  return { coverage: "unknown", stop: "budget", cursor };
}

/** One page per archive tick. A pending burst stays pinned across process
 * restarts and later snapshots. Only a page covering the pinned head may
 * advance its cursor. */
export async function archiveGroupPage(session: ServerSession, id: string, head: bigint, unread: boolean) {
  const key = buildConversationKey(id, true);
  const db = getDatabase();
  const account = session.accountId;
  const save = (captured: bigint, top: bigint | null, cursor: string | null) =>
    db.prepare("insert or replace into archive_progress(account_id,conversation_key,captured,head,cursor) values(?,?,?,?,?)")
      .run(account, key, String(captured), top === null ? null : String(top), cursor);
  const saved = db.prepare("select * from archive_progress where account_id=? and conversation_key=?")
    .get(account, key);
  if (saved?.stalled_head === String(head)) return false;
  // No prior baseline for a first unread group. Capture one page only.
  const captured = saved ? BigInt(String(saved.captured)) : unread ? BigInt(0) : head;
  const top = saved?.head ? BigInt(String(saved.head)) : head;
  if (top <= captured) {
    if (!saved) save(captured, null, null);
    return true;
  }
  // Probe just above the pinned head. This synthetic bound must never be
  // included in the page chain, even if a concurrent snapshot now owns it.
  const first = !saved?.cursor || String(saved.cursor) === String(top + BigInt(1));
  const cursor = saved?.cursor ? String(saved.cursor) : String(top + BigInt(1));
  if (!saved?.cursor) save(captured, top, cursor);
  let advanced = false;
  await fetchAndStorePage(session, {
    id, isGroup: true, conversationKey: key, maxMid: cursor, count: GROUP_HISTORY_PAGE_LIMIT, background: true, probe: first,
    commitPage(page) {
      const range = findRangeContaining(account, key, top);
      if (page.minOrd === null || page.minOrd >= messageOrdFromId(cursor) || !range || range.minOrd > page.minOrd) {
        db.prepare("update archive_progress set stalled_head=? where account_id=? and conversation_key=?")
          .run(String(head), account, key);
        return;
      }
      if (captured === BigInt(0) || range.minOrd <= captured) save(top, null, null);
      else save(captured, top, String(range.minOrd));
      advanced = true;
    },
  });
  return advanced;
}

export function messagesScope(accountId: string, conversationKey: string): string {
  return `messages:${accountId}:${conversationKey}`;
}

export function messageIdOf(raw: RawWeiboMsg): string {
  return referenceId(raw.id ?? raw.mid) ?? "";
}

export function historyPage(session: ServerSession, params: Parameters<typeof fetchRawMessages>[1],
  timeout = 8000, background = false) {
  const request = () => historyRequest(session.accountId, () => {
    params.signal?.throwIfAborted();
    return fetchRawMessages(session.cookie, params, timeout);
  }, background);
  if (params.signal) return request();
  return singleFlight(JSON.stringify(["page", session.accountId, params.isGroup, params.id,
    params.maxMid, params.count, timeout]), request);
}

export function toUpsert(raw: RawWeiboMsg): MessageUpsert {
  const normalized = normalizeMessage(raw);
  const messageId = messageIdOf(raw);
  // The preserved body is the readable text of the segments, so an image whose body is only a
  // placeholder caption does not enter the search index as if it were content.
  const bodyText = getMessageBodyText(raw);
  return {
    messageId,
    ord: messageOrdFromId(messageId),
    time: normalized.time ?? 0,
    rawJson: JSON.stringify(raw),
    quoteSourceId: quoteSourceId(raw),
    isRecalled: classifyMessage(raw) === "recalled",
    bodyText: bodyText.length > 0 ? bodyText : null,
    imageUrl: normalized.imageUrl ?? null,
  };
}

/**
 * Read-time projection: raw record through the shared normalizer, then the store's own facts —
 * a recall never un-sets itself, and a body captured before the recall wins over the tombstone.
 */
export function visibleMessage(row: StoredMessageRow, ownUserId?: string): WeiboMessage | null {
  try {
    const raw = storedPayload(row.rawJson, row.messageId);
    if (raw) return projectMessage(row, raw, ownUserId);
  } catch {
    // Old payloads can be valid JSON but carry an incompatible nested shape.
  }
  if (row.originalJson) {
    const original = storedPayload(row.originalJson, row.messageId);
    if (original) {
      try { return projectMessage({ ...row, originalJson: null, summaryOnly: true }, original, ownUserId); }
      catch { /* Retain the separately preserved body below. */ }
    }
  }
  const fallback = normalizeMessage({
    id: row.messageId, mid: row.messageId, time: row.time,
    content: row.preservedText || (row.preservedImage ? "[图片]" : "消息暂不可用"),
  }, ownUserId);
  if (row.preservedImage) fallback.imageUrl = row.preservedImage;
  if (row.isRecalled) {
    fallback.isRecalled = true;
    fallback.kind = "recalled";
    fallback.hasRecallArchive = Boolean(row.preservedText || row.preservedImage);
  }
  const sourceId = referenceId(row.quoteSourceId);
  if (sourceId && sourceId !== row.messageId) {
    fallback.quote = { sender: "", text: "原消息", id: sourceId, placeholder: true };
  }
  fallback.summaryOnly = true;
  return fallback;
}

export function storedPayload(json: string, id: string): RawWeiboMsg | null {
  try {
    const raw: RawWeiboMsg = JSON.parse(json);
    if (!raw || messageIdOf(raw) !== id || typeof (raw.content || raw.text || "") !== "string") return null;
    return raw;
  } catch {
    return null;
  }
}

function projectMessage(row: StoredMessageRow, raw: RawWeiboMsg, ownUserId?: string) {
  if (isBroadcastNotice(raw)) return null;
  let message = normalizeMessage(raw, ownUserId);
  if (row.summaryOnly) message.summaryOnly = true;
  const sourceId = referenceId(row.quoteSourceId);
  if (sourceId && sourceId !== row.messageId && message.kind === "chat") {
    message.quote = message.quote && (!message.quote.id || message.quote.id === sourceId)
      ? { ...message.quote, id: sourceId }
      : { sender: "", text: "原消息", id: sourceId, placeholder: true };
  }
  // "This identity was once seen recalled" is a fact the store holds and the raw record may no
  // longer carry. It is extra recall evidence, but it never outranks a higher-priority kind:
  // promoting a system notice to a recall is exactly the defect ADR-0004 §I removes.
  if (row.isRecalled && message.kind === "chat") {
    message.kind = "recalled";
    message.isRecalled = true;
  }
  const archived = row.originalJson && storedPayload(row.originalJson, row.messageId);
  if (message.kind === "recalled" && archived) {
    const original = normalizeMessage(archived, ownUserId);
    message = { ...original, kind: "recalled", isRecalled: true, recallNotice: message.recallNotice };
  }
  if (row.preservedText && !archived && (message.kind === "recalled" || !message.content)) {
    message.text = row.preservedText;
    message.content = row.preservedText;
  }
  // Older versions persisted every fid as an image URL. Never resurrect that stale value for a
  // typed file: it would bypass the segment classifier and recreate the broken-image regression.
  if (row.preservedImage && isImageAttachment(message)) {
    message.imageUrl = row.preservedImage;
  }
  if (message.kind === "recalled") {
    // Some stored recall records retain the actual attachment even without a prior text copy.
    const segments = parseMessageContent(message);
    message.hasRecallArchive = segments.length > 0 && (Boolean(archived || row.preservedText) ||
      segments.some(segment => segment.kind !== "text"));
    if (message.hasRecallArchive && message.recallNotice === message.content && !archived && !row.preservedText) {
      message.text = message.content = "";
    }
  }
  return message;
}

/** Date queries, quote lookups and timeline windows use the same account-scoped previews. */
export function visibleMessageWindow(session: ServerSession, key: ConversationKey, rows: StoredMessageRow[]) {
  const { accountId, ownUserId } = session;
  const files = offlineAttachments(accountId, key, rows.map(row => row.messageId));
  const messages = rows.flatMap(row => {
    const message = visibleMessage(row, ownUserId);
    if (!message) return [];
    const attachments = files.get(row.messageId);
    if (attachments) message.offlineAttachments = attachments;
    return [message];
  });
  completeQuotePreviews(messages, ids => storedMessagesById(accountId, key, ids).flatMap(row => {
    const source = visibleMessage(row, ownUserId);
    return source?.id === row.messageId ? [source] : [];
  }));
  return messages;
}

interface PageOutcome {
  /** Short-page hint for interactive pagination, never proof of date coverage. */
  shortPage: boolean;
  minOrd: bigint | null;
  maxOrd: bigint | null;
  /** The stored range this page created touched an interval that already existed. */
  overlapped: boolean;
}

export async function fetchAndStorePage(
  session: ServerSession,
  params: {
    id: string;
    isGroup: boolean;
    conversationKey: string;
    maxMid: string;
    count: number;
    background?: boolean;
    commitPage?: (page: PageOutcome) => void;
    probe?: boolean;
    signal?: AbortSignal;
  }
): Promise<PageOutcome> {
  if (params.conversationKey !== buildConversationKey(params.id, params.isGroup))
    throw new UpstreamProtocolError("History conversation mismatch");
  const limit = params.isGroup ? GROUP_HISTORY_PAGE_LIMIT : DIRECT_HISTORY_PAGE_LIMIT;
  // An inclusive cursor with count=1 would only ever return itself.
  const count = Math.min(Math.max(params.maxMid === "0" ? 1 : 2, params.count), limit);
  const rawMessages = await historyPage(session, {
    id: params.id,
    isGroup: params.isGroup,
    maxMid: params.maxMid,
    count, signal: params.signal,
  }, 8000, params.background);
  params.signal?.throwIfAborted();

  const anchorOrd = params.maxMid === "0" ? null : messageOrdFromId(params.maxMid);
  // Some responses repeat the cursor record; `before` is excluded from the served window.
  const pageRecords =
    anchorOrd === null
      ? rawMessages
      : rawMessages.filter((raw) => messageIdOf(raw) !== params.maxMid);

  const upserts = pageRecords.map(toUpsert);
  if (upserts.some(row => row.ord <= BigInt(0) || (anchorOrd !== null && row.ord >= anchorOrd)))
    throw new UpstreamProtocolError("History page outside cursor");
  const shortPage = !params.probe && rawMessages.length < count;

  let pageMinOrd: bigint | null = null;
  let pageMaxOrd: bigint | null = null;
  for (const upsert of upserts) {
    pageMinOrd = pageMinOrd === null ? upsert.ord : minOrd(pageMinOrd, upsert.ord);
    pageMaxOrd = pageMaxOrd === null ? upsert.ord : maxOrd(pageMaxOrd, upsert.ord);
  }

  // Anchoring the new interval at the cursor is what makes it adjacent to — and therefore
  // mergeable with — the interval the cursor came from (ADR-0003 §range-merge). It is only sound
  // for a cursor the store can vouch for: an arbitrary caller id would fabricate an upper bound
  // and mark the gap below it as covered, which is exactly what D4 forbids.
  const anchorIsKnown = !params.probe &&
    anchorOrd !== null &&
    (findRangeContaining(session.accountId, params.conversationKey, anchorOrd) !== null ||
      hasMessage(session.accountId, params.conversationKey, params.maxMid));

  const rangeMaxOrd = anchorIsKnown ? anchorOrd : pageMaxOrd;

  const existingRanges = listRanges(session.accountId, params.conversationKey);
  const incoming: MessageRange | null =
    pageMinOrd === null || rangeMaxOrd === null
      ? null
      : { minOrd: pageMinOrd, maxOrd: rangeMaxOrd, reachedStart: false };
  const overlapped =
    incoming !== null &&
    existingRanges.some(
      (range) => range.minOrd <= incoming.minOrd && incoming.minOrd <= range.maxOrd
    );

  const scope = messagesScope(session.accountId, params.conversationKey);
  const now = Date.now();
  runInTransaction(() => {
    upsertMessages(session.accountId, params.conversationKey, upserts, Math.floor(now / 1000));
    if (incoming) mergeRange(session.accountId, params.conversationKey, incoming);
    if (!params.probe) recordPage(session.accountId, params.conversationKey, params.maxMid,
      pageMinOrd, pageMaxOrd, shortPage);
    params.commitPage?.({ shortPage, minOrd: pageMinOrd, maxOrd: pageMaxOrd, overlapped });
    if (anchorOrd === null) writeSyncState(scope, Math.floor(now / 1000));
  });
  if (anchorOrd === null) storeGlobals().lastFetchMs.set(scope, now);

  return { shortPage, minOrd: pageMinOrd, maxOrd: pageMaxOrd, overlapped };
}
