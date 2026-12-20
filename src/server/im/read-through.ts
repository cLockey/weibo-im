import { historyProgress } from "@/server/store/history-state";
import { singleFlight } from "./history-queue";
import {
  GROUP_HISTORY_PAGE_LIMIT, fetchAndStorePage, historyPage, messageIdOf, messagesScope, toUpsert, visibleMessage,
} from "./history";
export { visibleMessage } from "./history";
import { offlineAttachments } from "@/server/backup/history";
import type { ConversationKey, SearchHit, UpstreamStatus } from "@/types/api";
import type { WeiboContact, WeiboMessage } from "@/types/im";
import { isArchivableContactType } from "@/domain/im/conversation";
import {
  RawWeiboContact,
  RawWeiboMsg,
  filterAndNormalizeContacts,
  groupContactMessage,
  normalizeMessage,
  quoteSourceId,
} from "@/server/weibo/normalize";
import { parseMessageContent } from "@/domain/im/message-content";
import { classifyMessage } from "@/domain/im/message-kind";
import { fetchRawContacts } from "@/server/weibo/service";
import { UpstreamProtocolError } from "@/server/weibo/errors";
import {
  SessionMissingError,
  WeiboApiError,
  sanitizeErrorMessage,
} from "@/server/weibo/errors";
import { buildConversationKey } from "@/server/weibo/validation";
import { storedMessage } from "@/server/store/messages";
import { rememberQuoteSource } from "@/server/store/migrations/quote-sources";
import { rememberOutgoingQuote } from "@/server/store/outgoing-quotes";
import { getDatabase } from "@/server/store/db";
import { recordUpstreamOutcome } from "@/server/observability/upstream-log";
import type { ServerSession } from "@/server/weibo/session";
import {
  ContactSnapshotRow,
  adoptCookieNamespaces,
  MessageUpsert,
  StoredMessageHit,
  StoredWindowRow,
  countMessages,
  countMessagesBelow,
  countMessagesInWindow,
  countStoredContacts,
  findRangeContaining,
  listRanges,
  listStoredContacts,
  maxOrd,
  mergeRange,
  messageOrdFromId,
  minOrd,
  readSyncState,
  replaceContactsSnapshot,
  runInTransaction,
  upsertMessageSnapshot,
  searchPreservedText,
  searchPreservedTextAsync,
  selectMessageWindow,
  storeGlobals,
  tryMessageOrdFromId,
  upsertMessages,
  writeSyncState,
} from "@/server/store";

const CONTACTS_TTL_MS = 3000;
const MESSAGES_TTL_MS = 2000;
const HISTORY_METADATA_TTL_SECONDS = 5 * 60;
const HISTORY_RETRY_MS = 30_000;
const MAX_BACKFILL_PAGES = 5;
const POLL_PAGE_COUNT = 20;

function contactsScope(accountId: string): string {
  return `contacts:${accountId}`;
}

export async function invalidateContactSettings(accountId: string): Promise<void> {
  const { inflight, lastFetchMs } = storeGlobals();
  const scope = contactsScope(accountId);
  await Promise.allSettled([inflight.get(scope)]);
  lastFetchMs.delete(scope);
}

/** A confirmed upstream delivery must not turn into a retryable send when the local write fails. */
export function saveOutgoingQuote(session: ServerSession, key: ConversationKey, replyId: string, sourceId: string) {
  try {
    return runInTransaction(() =>
      rememberOutgoingQuote(getDatabase(), session.accountId, key, replyId, sourceId, session.ownUserId));
  } catch {
    console.warn("Could not save the acknowledged outgoing quote relationship");
    return false;
  }
}

export async function invalidateAfterSend(accountId: string, conversationKey: ConversationKey): Promise<void> {
  const { inflight, lastFetchMs } = storeGlobals();
  const contacts = contactsScope(accountId);
  const messages = messagesScope(accountId, conversationKey);
  // A poll started before the send can still write its old snapshot and renew the TTL.
  await Promise.allSettled([inflight.get(contacts), inflight.get(`${messages}:latest`)]);
  lastFetchMs.delete(contacts);
  lastFetchMs.delete(messages);
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function isStale(scope: string, ttlMilliseconds: number): boolean {
  const lastFetchMs = storeGlobals().lastFetchMs.get(scope);
  return lastFetchMs === undefined || Date.now() - lastFetchMs >= ttlMilliseconds;
}

function fetchedAtSeconds(scope: string): number | null {
  const lastFetchMs = storeGlobals().lastFetchMs.get(scope);
  return lastFetchMs === undefined ? null : Math.floor(lastFetchMs / 1000);
}

/**
 * When upstream last served a successful latest page for this scope, surviving a restart.
 *
 * The in-memory clock is authoritative while the process lives, but it is deliberately reset on
 * every start (`StoreGlobals.lastFetchMs`), which left `fetchedAt: null` on a relaunched app that
 * was in fact showing hours-old rows (S-52). `sync_state` is written from the same place, so the
 * fallback carries the same meaning and an older-page fetch still does not refresh it.
 */
function effectiveFetchedAt(scope: string): number | null {
  return fetchedAtSeconds(scope) ?? readSyncState(scope);
}

function upstreamStatusFor(scope: string, failure: WeiboApiError | null): UpstreamStatus {
  const fetchedAt = effectiveFetchedAt(scope);
  if (!failure) {
    return { status: "ok", fetchedAt };
  }
  return {
    status: "unreachable",
    fetchedAt,
    error: { code: failure.errorCode, message: sanitizeErrorMessage(failure.message) },
  };
}

/**
 * Decides whether an upstream failure may be masked by local history. `SESSION_MISSING` always
 * surfaces as 401. With no local data, the original error reaches the caller (ADR-0003).
 */
function classifyFailure(error: unknown, hasLocalData: boolean): WeiboApiError {
  if (error instanceof SessionMissingError) {
    throw error;
  }
  if (!(error instanceof WeiboApiError)) {
    throw error;
  }
  if (!hasLocalData) {
    throw error;
  }
  return error;
}

export async function readGroupReactions(session: ServerSession, gid: string, mid: string) {
  const raw = await historyPage(session, {
    id: gid, isGroup: true, maxMid: String(messageOrdFromId(mid) + BigInt(1)), count: 2,
  });
  const message = raw.find(row => messageIdOf(row) === mid);
  if (!message) throw new UpstreamProtocolError("未能回读这条消息的点赞状态");
  upsertMessages(session.accountId, `group:${gid}`, [toUpsert(message)], nowSeconds());
  return normalizeMessage(message).reactions ?? [];
}

/** Read one exact identity without advancing the timeline cursor or marking anything read. */
export async function readQuoteRecord(session: ServerSession, key: ConversationKey, id: string, upstream: boolean, signal?: AbortSignal) {
  adoptCookieNamespaces(session.accountId);
  const ord = messageOrdFromId(id);
  if (upstream) {
    const rows = await historyPage(session, {
      id: key.slice(key.indexOf(":") + 1), isGroup: key.startsWith("group:"),
      maxMid: String(ord + BigInt(1)), count: 20, signal,
    });
    const match = rows.find(row => messageIdOf(row) === id);
    if (match) {
      // Use only the page supplied by the server. The numeric probe is not a known successor.
      const records = rows.map(toUpsert);
      runInTransaction(() => {
        upsertMessages(session.accountId, key, records, nowSeconds());
        const ords = records.map(row => row.ord);
        mergeRange(session.accountId, key, { minOrd: ords.reduce(minOrd), maxOrd: ords.reduce(maxOrd), reachedStart: false });
      });
    }
  }
  const target = storedMessage(session.accountId, key, id);
  if (!target) return [];
  const range = findRangeContaining(session.accountId, key, ord);
  const window = range && ord < BigInt("9223372036854775807")
    ? selectMessageWindow(session.accountId, key, ord + BigInt(1), 20).filter(row => row.ord >= range.minOrd)
    : [target];
  const files = offlineAttachments(session.accountId, key, window.map(row => row.messageId));
  return window.flatMap(row => {
    const message = visibleMessage(row, session.ownUserId);
    if (!message) return [];
    const attachments = files.get(row.messageId);
    if (attachments) message.offlineAttachments = attachments;
    return [message];
  });
}

/** Search only backwards from this reply. The final upstream page may straddle
 * the cutoff. Never treat a short local window or a stalled cursor as proof. */
export async function quoteHistoryRange(
  session: ServerSession, key: `group:${string}`, replyId: string, since: number, signal: AbortSignal,
) {
  const ord = messageOrdFromId(replyId);
  for (;;) {
    signal.throwIfAborted();
    const range = findRangeContaining(session.accountId, key, ord);
    if (!range || range.reachedStart) return range;
    const cursor = String(range.minOrd);
    const oldest = storedMessage(session.accountId, key, cursor);
    if (oldest && !oldest.summaryOnly && oldest.time > 0 && oldest.time < since) return range;
    if (!oldest || oldest.summaryOnly || oldest.time <= 0) return null;
    const result = await fetchAndStorePage(session, {
      id: key.slice(6), isGroup: true, conversationKey: key,
      maxMid: cursor, count: GROUP_HISTORY_PAGE_LIMIT, signal,
    });
    if (result.shortPage) return findRangeContaining(session.accountId, key, ord);
    if (result.minOrd === null || result.minOrd >= range.minOrd) {
      return null;
    }
  }
}

/**
 * Walks older pages after the response has been built, closing the gap between a disjoint latest
 * page and the history already stored. Capped at five pages; any hole left behind is picked up by
 * the older-page coverage test on the next scroll.
 */
async function backfillOlderPages(
  session: ServerSession,
  params: {
    id: string;
    isGroup: boolean;
    conversationKey: string;
    count: number;
    fromOrd: bigint;
    gapTargetOrd: bigint | null;
  }
): Promise<void> {
  let cursorOrd = params.fromOrd;
  for (let page = 0; page < MAX_BACKFILL_PAGES; page += 1) {
    const outcome = await fetchAndStorePage(session, {
      id: params.id,
      isGroup: params.isGroup,
      conversationKey: params.conversationKey,
      background: true,
      maxMid: String(cursorOrd),
      count: params.count,
    });
    if ((outcome.shortPage && params.gapTargetOrd === null) || outcome.minOrd === null || outcome.minOrd >= cursorOrd) {
      return;
    }
    if (params.gapTargetOrd !== null && outcome.minOrd <= params.gapTargetOrd) {
      return;
    }
    cursorOrd = outcome.minOrd;
  }
}

/** One walk per conversation. Each page re-enters the account queue. */
function scheduleBackfill(
  scope: string,
  session: ServerSession,
  params: {
    id: string;
    isGroup: boolean;
    conversationKey: string;
    count: number;
    fromOrd: bigint;
    gapTargetOrd: bigint | null;
  }
): void {
  const globals = storeGlobals();
  if (globals.backfills.has(scope)) {
    return;
  }
  const settled = backfillOlderPages(session, params).catch(() => undefined);
  globals.backfills.set(
    scope,
    settled.finally(() => {
      globals.backfills.delete(scope);
    })
  );
}

/** Lets tests await the opportunistic work the response deliberately does not wait for. */
export async function settleBackfillsForTests(): Promise<void> {
  const globals = storeGlobals();
  while (globals.backfills.size > 0) {
    await Promise.all([...globals.backfills.values()]);
  }
}

export interface ReadMessagesParams {
  background?: boolean;
  id: string;
  isGroup: boolean;
  /** Message id the window stops below; excluded from the result. */
  before: string | null;
  count: number;
}

export interface ReadMessagesResult {
  conversationKey: ConversationKey;
  messages: WeiboMessage[];
  hasMore: boolean;
  nextCursor: string | null;
  upstream: UpstreamStatus;
}

/**
 * Cuts a window at the lower bound of the interval its newest row belongs to (ADR-0003 D4).
 *
 * The store window is filled by row count, so without this it spans a hole: two rows either side
 * of a gap arrive adjacent in one page, and `nextCursor` jumps past the missing segment for good,
 * because the cursor then lands in the lower interval whose own coverage test is already
 * satisfied. Stopping at the boundary makes the next page's cursor the interval's lower bound,
 * where the coverage test fails and the hole is fetched. Fewer than `count` rows is the expected
 * outcome at a boundary and never means the conversation start: `hasMore` is derived from the
 * stored rows and intervals below, never from how many rows this page happened to hold.
 */
function clampWindowToItsInterval(
  accountId: string,
  conversationKey: string,
  window: StoredWindowRow[]
): StoredWindowRow[] {
  let topOrd: bigint | null = null;
  for (const row of window) {
    if (topOrd === null || row.ord > topOrd) {
      topOrd = row.ord;
    }
  }
  if (topOrd === null) {
    return window;
  }
  const topRange = findRangeContaining(accountId, conversationKey, topOrd);
  if (!topRange) {
    return window.filter(row => row.ord === topOrd);
  }
  return window.filter((row) => row.ord >= topRange.minOrd);
}

/** Revalidate exactly the visible rows; a metadata refresh cannot change range coverage. */
async function refreshCachedGroupPage(
  session: ServerSession,
  groupId: string,
  conversationKey: string,
  before: string,
  rows: StoredWindowRow[]
): Promise<void> {
  const globals = storeGlobals();
  const recentFailure = globals.historyRefreshFailure;
  if (recentFailure?.accountId === session.accountId && Date.now() < recentFailure.retryAt) {
    throw recentFailure.error;
  }
  const scope = messagesScope(session.accountId, conversationKey);
  await singleFlight(`${scope}:metadata:${before}:${rows.length}`, async () => {
    const pending = new Set(rows.map(row => row.messageId));
    const updates: MessageUpsert[] = [];
    const oldestOrd = rows.reduce((lowest, row) => minOrd(lowest, row.ord), rows[0].ord);
    let cursor = before;
    // The group endpoint normally excludes max_mid. Allow one repeated anchor per page too.
    const pageBudget = Math.ceil(rows.length / (GROUP_HISTORY_PAGE_LIMIT - 1));
    try {
      for (let page = 0; page < pageBudget; page++) {
        const count = Math.min(pending.size + 1, GROUP_HISTORY_PAGE_LIMIT);
        const raw = await historyPage(session, {
          id: groupId, isGroup: true, maxMid: cursor, count,
        }, 3000);
        let next = messageOrdFromId(cursor);
        for (const message of raw) {
          const id = messageIdOf(message);
          next = minOrd(next, messageOrdFromId(id));
          if (pending.delete(id)) updates.push(toUpsert(message));
        }
        if (!pending.size || raw.length < count || next <= oldestOrd || next === messageOrdFromId(cursor)) break;
        cursor = String(next);
      }
    } catch (error) {
      const failure = classifyFailure(error, rows.length > 0);
      globals.historyRefreshFailure = { accountId: session.accountId, retryAt: Date.now() + HISTORY_RETRY_MS, error: failure };
      throw failure;
    }
    upsertMessages(session.accountId, conversationKey, updates, nowSeconds());
  });
}

function needsUpstream(
  accountId: string,
  conversationKey: string,
  beforeOrd: bigint | null,
  count: number,
  scope: string
): boolean {
  if (beforeOrd === null) {
    return isStale(scope, MESSAGES_TTL_MS);
  }
  const range = findRangeContaining(accountId, conversationKey, beforeOrd);
  if (!range) {
    return true;
  }
  const paused = beforeOrd > range.minOrd &&
    historyProgress(accountId, conversationKey)?.pause_at === String(range.minOrd);
  if ((range.reachedStart || paused) && !countMessagesBelow(accountId, conversationKey, range.minOrd)) {
    return false;
  }
  return countMessagesInWindow(accountId, conversationKey, range.minOrd, beforeOrd) < count;
}

export async function readMessages(
  session: ServerSession,
  params: ReadMessagesParams
): Promise<ReadMessagesResult> {
  adoptCookieNamespaces(session.accountId);
  const conversationKey = buildConversationKey(params.id, params.isGroup);
  const scope = messagesScope(session.accountId, conversationKey);
  const beforeOrd = params.before === null ? null : messageOrdFromId(params.before);

  let failure: WeiboApiError | null = null;
  let shortPageHint = false;
  let stalled = false;
  // A store-only read is not evidence about upstream either way, so it must not clear or
  // extend the failure streak the log tracks.
  let attemptedUpstream = false;

  const fetchPage = needsUpstream(session.accountId, conversationKey, beforeOrd, params.count, scope);
  if (fetchPage) {
    attemptedUpstream = true;
    try {
      // Scheduling lives inside the shared call so joiners inherit the leader's decision instead
      // of each queuing an identical walk.
      const outcome = await singleFlight(`${scope}:${params.before ?? "latest"}`, async () => {
        const pageOutcome = await fetchAndStorePage(session, {
          id: params.id,
          isGroup: params.isGroup,
          conversationKey,
          background: params.background,
          maxMid: params.before ?? "0",
          count: params.count,
        });
        if (beforeOrd === null && pageOutcome.minOrd !== null) {
          // The lower edge is the durable resume cursor. A new head may overlap
          // the upper interval while leaving the interrupted gap untouched.
          const edge = findRangeContaining(session.accountId, conversationKey, pageOutcome.minOrd)!.minOrd;
          const target = selectMessageWindow(session.accountId, conversationKey, edge, 1)[0];
          const paused = historyProgress(session.accountId, conversationKey)?.stalled_at === String(edge);
          if (!paused && (target || (!pageOutcome.overlapped && !pageOutcome.shortPage))) {
            scheduleBackfill(scope, session, {
              id: params.id, isGroup: params.isGroup, conversationKey, count: params.count,
              fromOrd: edge, gapTargetOrd: target?.ord ?? null,
            });
          }
        }
        return pageOutcome;
      });
      stalled = beforeOrd !== null && outcome.minOrd === null;
      shortPageHint = outcome.shortPage;
    } catch (error: unknown) {
      failure = classifyFailure(error, countMessages(session.accountId, conversationKey) > 0);
    }
  } else if (beforeOrd !== null) {
    const range = findRangeContaining(session.accountId, conversationKey, beforeOrd);
    shortPageHint = Boolean(range?.reachedStart);
  } else {
    shortPageHint =
      countMessages(session.accountId, conversationKey) === 0 &&
      listRanges(session.accountId, conversationKey).length === 0 &&
      fetchedAtSeconds(scope) !== null;
  }

  const storedWindow = () => clampWindowToItsInterval(
    session.accountId,
    conversationKey,
    selectMessageWindow(session.accountId, conversationKey, beforeOrd, params.count)
  );
  // A legacy cache without page evidence is still readable offline. Do not
  // manufacture an interval or suppress the next upstream attempt.
  const localOnly = failure && (beforeOrd === null || !listRanges(session.accountId, conversationKey).length);
  let window = localOnly
    ? selectMessageWindow(session.accountId, conversationKey, beforeOrd, params.count)
    : storedWindow();
  if (!fetchPage && beforeOrd !== null && params.isGroup &&
      window.some(row => row.summaryOnly || nowSeconds() - row.lastSeenAt >= HISTORY_METADATA_TTL_SECONDS)) {
    attemptedUpstream = true;
    try {
      await refreshCachedGroupPage(session, params.id, conversationKey, String(beforeOrd), window);
      window = storedWindow();
    } catch (error) {
      failure = classifyFailure(error, window.length > 0);
    }
  }
  if (attemptedUpstream) recordUpstreamOutcome(scope, "messages", failure);

  if (!localOnly && (failure || stalled) && beforeOrd !== null) {
    // A stalled or failed gap fill can leave the newest available row in a disjoint older interval.
    // Only rows continuously covered from the requested cursor are safe to advance past.
    const covered = findRangeContaining(session.accountId, conversationKey, beforeOrd);
    window = covered ? window.filter(row => row.ord >= covered.minOrd) : [];
  }

  let windowMinOrd: bigint | null = null;
  let windowMinId: string | null = null;
  for (const row of window) {
    if (windowMinOrd === null || row.ord < windowMinOrd) {
      windowMinOrd = row.ord;
      windowMinId = row.messageId;
    }
  }

  const bottomOrd = windowMinOrd ?? beforeOrd;
  const rowsBelow =
    bottomOrd === null ? 0 : countMessagesBelow(session.accountId, conversationKey, bottomOrd);

  // Rows below the clamped bottom include every lower interval, so a clamped page still reports
  // more history; `reached_start` only ends the conversation for the bottom-most interval.
  let hasMore: boolean;
  if (rowsBelow > 0 || (failure && beforeOrd !== null && windowMinId === null)) {
    hasMore = true;
  } else if (bottomOrd === null) {
    hasMore = !shortPageHint;
  } else {
    const range = findRangeContaining(session.accountId, conversationKey, bottomOrd);
    const progress = historyProgress(session.accountId, conversationKey);
    const paused = progress?.pause_at === String(bottomOrd) || progress?.stalled_at === String(bottomOrd);
    hasMore = range ? !range.reachedStart && !paused : !shortPageHint;
  }

  const offline = offlineAttachments(session.accountId, conversationKey, window.map(row => row.messageId));
  return {
    conversationKey,
    messages: window
      .map(row => {
        const message = visibleMessage(row, session.ownUserId);
        const attachments = offline.get(row.messageId);
        if (message && attachments) message.offlineAttachments = attachments;
        return message;
      })
      .filter((message) => message !== null),
    hasMore,
    // The cursor comes from the raw window, so a page of hidden broadcasts still pages forward.
    nextCursor: windowMinId,
    upstream: upstreamStatusFor(scope, failure),
  };
}

export interface ReadPollResult {
  conversationKey: ConversationKey;
  newMessages: WeiboMessage[];
  upstream: UpstreamStatus;
}

export async function readLatestMessages(
  session: ServerSession,
  params: { id: string; isGroup: boolean }
): Promise<ReadPollResult> {
  const result = await readMessages(session, {
    id: params.id,
    isGroup: params.isGroup,
    before: null,
    count: POLL_PAGE_COUNT, background: true,
  });
  return {
    conversationKey: result.conversationKey,
    newMessages: result.messages,
    upstream: result.upstream,
  };
}

function toContactSnapshotRow(
  raw: RawWeiboContact,
  position: number
): ContactSnapshotRow | null {
  if (!isArchivableContactType(raw.user?.type)) return null;
  const userId = raw.user?.id;
  if (userId === undefined || userId === null || !/^[1-9]\d*$/.test(String(userId))) {
    return null;
  }
  const conversationKey = buildConversationKey(String(userId), raw.user?.type === 2);
  const lastMessageId = raw.message ? messageIdOf(raw.message) : "";
  const lastMessageOrd = lastMessageId ? tryMessageOrdFromId(lastMessageId) : null;
  return {
    conversationKey,
    rawJson: JSON.stringify(raw),
    unreadCount: Number(raw.unread_count) || 0,
    lastMessageId: lastMessageId.length > 0 ? lastMessageId : null,
    lastMessageOrd,
    position,
  };
}

export interface ReadContactsResult {
  contacts: WeiboContact[];
  upstream: UpstreamStatus;
}

function archiveMessageSnapshot(accountId: string, key: string, raw: RawWeiboMsg, now: number): void {
  const kind = classifyMessage(raw);
  if (kind !== "recalled") {
    if (kind !== "chat") return;
    const segments = parseMessageContent(raw);
    // Some media summaries carry only a generic caption, without the attachment itself.
    if (!segments.length || (Number(raw.media_type) > 0 && segments.every(segment => segment.kind === "text"))) {
      const source = quoteSourceId(raw);
      if (source) rememberQuoteSource(getDatabase(), accountId, key, messageIdOf(raw), source);
      return;
    }
  }
  const record = toUpsert(raw);
  if (upsertMessageSnapshot(accountId, key, record, now)) {
    // A summary proves only this one ID, never coverage between successive snapshots.
    mergeRange(accountId, key, { minOrd: record.ord, maxOrd: record.ord, reachedStart: false });
  }
}

export async function readContacts(session: ServerSession): Promise<ReadContactsResult> {
  adoptCookieNamespaces(session.accountId);
  const scope = contactsScope(session.accountId);
  let failure: WeiboApiError | null = null;
  let attemptedUpstream = false;

  if (isStale(scope, CONTACTS_TTL_MS)) {
    attemptedUpstream = true;
    try {
      await singleFlight(scope, async () => {
        const rawContacts = await fetchRawContacts(session.cookie);
        const fetchedAtMs = Date.now();
        const fetchedAt = Math.floor(fetchedAtMs / 1000);
        runInTransaction(() => {
          const rows: ContactSnapshotRow[] = [];
          for (const [position, raw] of rawContacts.entries()) {
            const row = toContactSnapshotRow(raw, position);
            if (!row) continue;
            rows.push(row);
            if (raw.message && row.lastMessageOrd !== null && row.lastMessageOrd > BigInt(0)) {
              const message = raw.user?.type === 2 ? groupContactMessage(raw.message) : raw.message;
              archiveMessageSnapshot(session.accountId, row.conversationKey, message, fetchedAt);
            }
          }
          replaceContactsSnapshot(session.accountId, rows, fetchedAt);
          writeSyncState(scope, fetchedAt);
        });
        storeGlobals().lastFetchMs.set(scope, fetchedAtMs);
      });
    } catch (error: unknown) {
      const hasSnapshot = readSyncState(scope) !== null || countStoredContacts(session.accountId) > 0;
      failure = classifyFailure(error, hasSnapshot);
    }
  }

  if (attemptedUpstream) {
    recordUpstreamOutcome(scope, "contacts", failure);
  }

  const storedContacts = listStoredContacts(session.accountId).flatMap(row => {
    try {
      const raw = JSON.parse(row.rawJson) as RawWeiboContact;
      if (raw?.user) return [raw];
    } catch { /* Recover identity from the scoped mirror below. */ }
    const [kind, id] = row.conversationKey.split(":");
    return [{ user: { id, type: kind === "group" ? 2 : 1, name: id }, unread_count: row.unreadCount }];
  });

  return {
    contacts: filterAndNormalizeContacts(storedContacts, session.ownUserId),
    upstream: upstreamStatusFor(scope, failure),
  };
}

export interface SearchMessagesParams {
  query: string;
  conversationKey: string | null;
  count: number;
}

function visibleSearchHits(rows: StoredMessageHit[], ownUserId?: string): SearchHit[] {
  const hits: SearchHit[] = [];
  for (const row of rows) {
    const message = visibleMessage(row, ownUserId);
    if (message) hits.push({ conversationKey: row.conversationKey as ConversationKey, message });
  }
  return hits;
}

/** Local-only substring search; it never touches upstream (ADR-0003 HTTP table). */
export function searchMessages(
  session: ServerSession,
  params: SearchMessagesParams
): SearchHit[] {
  adoptCookieNamespaces(session.accountId);
  const hits = searchPreservedText(
    session.accountId,
    params.query,
    params.conversationKey,
    params.count
  );
  return visibleSearchHits(hits, session.ownUserId);
}

/** API variant that keeps large file-backed SQLite scans off the Node event loop. */
export async function searchMessagesAsync(
  session: ServerSession,
  params: SearchMessagesParams
): Promise<SearchHit[]> {
  adoptCookieNamespaces(session.accountId);
  const hits = await searchPreservedTextAsync(
    session.accountId,
    params.query,
    params.conversationKey,
    params.count
  );
  return visibleSearchHits(hits, session.ownUserId);
}
