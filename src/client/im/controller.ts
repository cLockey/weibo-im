import { navigateQuote } from "./quote-navigation";
import { WeiboContact, WeiboMessage, IMSettings } from "@/types/im";
import type { UpstreamStatus } from "@/types/api";
import {
  getContactConversationKey,
  parseConversationKey,
  reconcileContacts,
} from "@/domain/im/conversation";
import { getMessageId, getMessageSenderId, mergeMessages, isMessageMention, isMessageRecalled } from "@/domain/im/message";
import { parseMessageContent } from "@/domain/im/message-content";
import { readDesktopReminder, writeDesktopReminder } from "./desktop-group-reminder";
import { newerThan, readPosition, savePosition } from "./local-unread";
import type { DesktopGroupReminder } from "@/types/im";
import { canRevealMessage, hidesBanner, type BannerFilter } from "@/domain/im/banner-filter";
import { contactGroupRules, groupException, matchesDesktopReminder } from "@/domain/im/group-notifications";
import * as transport from "@/client/im/transport";
import { notifyDesktop, playMessageSound } from "@/client/im/notifications";

export interface ConversationViewState {
  messages: WeiboMessage[];
  loading: boolean;
  loadingHistory: boolean;
  hasMoreHistory: boolean;
  nextCursor: string | null;
  error: string | null;
  readState: "idle" | "pending" | "acknowledged" | "error";
  readError: string | null;
  awaitingBodyId: string | null;
  initialUnreadCount: number;
  openingLatestId: string | null;
  /** A search-driven backward extension of this conversation's window is paging right now. */
  searchExtending: boolean;
  /** Why the last extension stopped early; the pages fetched before it are kept. */
  searchExtendError: string | null;
}

export interface ImSnapshot {
  accountId: string;
  /** A new login can reuse both the account ID and every message ID. */
  toastSession: symbol | null;
  readVerification: "checking" | "failed" | null;
  contacts: WeiboContact[];
  contactsLoading: boolean;
  contactsError: string | null;
  /**
   * The failure code behind `contactsError`, so the UI can tell "never logged in"
   * (`SESSION_MISSING`) from "the session stopped working" (`SESSION_EXPIRED`). Those need
   * different words and, on the desktop, the same button.
   */
  contactsErrorCode: string | null;
  selectedKey: string | null;
  conversations: Record<string, ConversationViewState>;
  /**
   * Reachability of the two upstream channels, kept apart on purpose.
   *
   * They were one field, written by both the 12s contact refresh and the 4s message poll, so a
   * conversation whose messages could not be fetched had its warning erased by the next healthy
   * contact read and re-raised 4s later — the banner blinked instead of staying on (S-52).
   */
  contactsUpstream: UpstreamStatus | null;
  messagesUpstream: UpstreamStatus | null;
  /** Derived from the two above; what the UI actually renders. Recomputed on every publish. */
  upstream: UpstreamSummary;
}

/** The reachability question the UI asks, answered across both channels at once. */
export interface UpstreamSummary {
  errorCode: string | null;
  /** Either channel failed its most recent upstream read. */
  offline: boolean;
  /** The failure is one only a re-login can clear, so the UI must offer that exit. */
  sessionExpired: boolean;
  /** Unix seconds of the most recent success across both channels; null if neither ever did. */
  lastSyncedAt: number | null;
}

/**
 * Session failures are the one upstream error a reader cannot wait out. The server may serve them
 * as a 200 carrying cached rows (ADR-0003), in which case this code inside `upstream.error` is the
 * only evidence that the session is dead rather than the network being slow.
 */
export function isSessionFailureCode(code: string | null | undefined): boolean {
  return code === "SESSION_MISSING" || code === "SESSION_EXPIRED";
}

function isIdentityFailure(error: unknown): error is transport.ImTransportError {
  return error instanceof transport.ImTransportError && (error.status === 401 || error.code === "ACCOUNT_MISMATCH");
}

const EMPTY_UPSTREAM_SUMMARY: UpstreamSummary = {
  errorCode: null, offline: false, sessionExpired: false, lastSyncedAt: null,
};

function summarizeUpstream(
  contacts: UpstreamStatus | null,
  messages: UpstreamStatus | null
): UpstreamSummary {
  const channels = [contacts, messages].filter((channel): channel is UpstreamStatus => channel !== null);
  const failed = channels.filter(channel => channel.status === "unreachable");
  const expiry = failed.find(channel => isSessionFailureCode(channel.error?.code));
  const fetchedTimes = (failed.length ? failed : channels)
    .map(channel => channel.fetchedAt)
    .filter((fetchedAt): fetchedAt is number => typeof fetchedAt === "number");
  return {
    errorCode: (expiry ?? failed[0])?.error?.code ?? null,
    offline: failed.length > 0,
    sessionExpired: channels.some(channel => isSessionFailureCode(channel.error?.code)),
    lastSyncedAt: fetchedTimes.length ? Math.max(...fetchedTimes) : null,
  };
}

function sameUpstreamSummary(left: UpstreamSummary, right: UpstreamSummary): boolean {
  return left.errorCode === right.errorCode && left.offline === right.offline && left.sessionExpired === right.sessionExpired &&
    left.lastSyncedAt === right.lastSyncedAt;
}

export interface ControllerOptions {
  privacyMode?: boolean;
  settings: IMSettings;
  onToast: (toast: { title: string; body: string; isMention?: boolean; toastSession?: symbol }) => void;
  /**
   * Asks the desktop host to renew an expired session without the user (ADR-0005); resolves
   * whether it did. Absent outside the desktop app, where expiry goes straight to the prompt.
   */
  renewSession?: () => Promise<boolean>;
}

export const EMPTY_VIEW: ConversationViewState = {
  messages: [], loading: false, loadingHistory: false, hasMoreHistory: false,
  nextCursor: null, error: null, readState: "idle", readError: null, awaitingBodyId: null,
  initialUnreadCount: 0, openingLatestId: null,
  searchExtending: false, searchExtendError: null,
};

type RequestKind = "load" | "history" | "poll" | "read" | "extend";

// A timestamp or mention badge alone paints a bubble even when the body is missing.
function hasBody(message: WeiboMessage) {
  return !message.summaryOnly && (isMessageRecalled(message) ||
    parseMessageContent(message).some(segment => segment.kind !== "text" || segment.text.trim().length > 0));
}

export function waitingForReadBody(view: ConversationViewState) {
  const latest = view.messages.at(-1);
  return !!view.awaitingBodyId || (!!latest && !hasBody(latest));
}

// A successful HTTP response can contain only an older local archive. Only a
// healthy latest page (including a subsequent poll) can verify the opening unread.
function pendingBody(target: string | null, messages: WeiboMessage[], upstream: UpstreamStatus) {
  if (!target || upstream.status !== "ok") return target;
  return messages.some(message => (getMessageId(message) === target || newerThan(getMessageId(message), target)) &&
    hasBody(message)) ? null : target;
}

/** Per-page size for search extension; the messages route caps `count` at 100. */
const EXTEND_PAGE_SIZE = 100;
/**
 * Safety valve: an upstream that keeps handing out fresh cursors for pages we already hold would
 * otherwise page forever. Three times the ideal round trips is generous; the user can click again.
 */
const EXTEND_PAGE_BUDGET_FACTOR = 3;
const FOREGROUND_POLL_MS = 4_000;
const HIDDEN_POLL_MS = 30_000;
const FOREGROUND_CONTACTS_MS = 12_000;
const HIDDEN_CONTACTS_MS = 60_000;
const MAX_CACHED_CONVERSATIONS = 8;
/** A renewal that failed, or that Weibo still rejects, is not retried on every poll. */
const SESSION_RENEWAL_COOLDOWN_MS = 60_000;

/** `fetchedAt` is diagnostic metadata; the UI only changes when reachability/error changes. */
function sameUpstreamState(left: UpstreamStatus | null, right: UpstreamStatus): boolean {
  return left?.status === right.status &&
    left?.error?.code === right.error?.code &&
    left?.error?.message === right.error?.message;
}

function excludedPreview(contact: WeiboContact): boolean {
  const { message, bannerFilter } = contact;
  return !!message.isRecalled || message.kind === "recalled" ||
    (!message.summaryOnly && hidesBanner(bannerFilter, message));
}

export class ImController {
  private snapshot: ImSnapshot = {
    accountId: "", toastSession: null, readVerification: null, contacts: [], contactsLoading: true, contactsError: null, contactsErrorCode: null,
    selectedKey: null, conversations: {},
    contactsUpstream: null, messagesUpstream: null, upstream: EMPTY_UPSTREAM_SUMMARY,
  };
  private listeners = new Set<() => void>();
  private requests = new Map<RequestKind, AbortController>();
  private contactsRequest: AbortController | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private contactsTimer: ReturnType<typeof setTimeout> | null = null;
  private generation = 0;
  private running = false;
  private contactVersions = new Map<string, number>();
  private mentionVersions = new Map<string, number>();
  private acknowledgedLatest = new Map<string, string>();
  // Locally retained badges may exceed the reported count. Track the last counted preview
  // so that a withdrawal can subtract it only once, even if newer previews arrive.
  private retainedUnread = new Map<string, string>();
  private pendingGroupHistory = new Map<string, { after: string; count: number; remind: boolean }>();
  private notified = new Set<string>();
  // History and contact summaries are polled independently. Keep only live messages which
  // might acquire an official reminder label in the other response.
  private awaitingGroupNotice = new Map<string, { message: WeiboMessage; toastSession: symbol | null }>();
  private conversationAccess = new Map<string, number>();
  private accessSequence = 0;
  private renewal: Promise<boolean> | null = null;
  private lastRenewalAt = -Infinity;
  /** A contact refresh can discover an account change before the desktop signals it. */
  private sessionEpoch = 0;

  constructor(private options: ControllerOptions) {}

  getSnapshot = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  configure = (options: ControllerOptions) => { this.options = options; };

  private isDocumentHidden() {
    return typeof document !== "undefined" && document.visibilityState === "hidden";
  }

  private handleVisibilityChange = () => {
    if (!this.running) return;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    if (this.contactsTimer) clearTimeout(this.contactsTimer);
    this.pollTimer = null;
    this.contactsTimer = null;

    if (this.isDocumentHidden()) {
      // Background polling remains alive for notifications, just at a battery-friendly cadence.
      this.schedulePoll();
      this.scheduleContactsRefresh();
      return;
    }

    // A foreground restore should not wait for whichever background deadline happened to be armed.
    this.publish({ readVerification: "checking" });
    void this.refreshContacts();
    this.resumeActiveConversation();
  };

  /**
   * Re-enters whichever loop the active conversation belongs in: a conversation whose initial
   * load failed has no cursors and no messages, so polling it would leave it half-built — it
   * needs the full load retried instead.
   */
  private resumeActiveConversation() {
    const key = this.snapshot.selectedKey;
    const view = key ? this.snapshot.conversations[key] : null;
    if (view && view.error !== null) {
      void this.loadConversation();
      return;
    }
    void this.poll();
  }

  /**
   * Rearms the recovery timer after a failed initial load, at the poll cadence.
   *
   * Nothing else will: `loadConversation` enters through `cancelSelection`, which clears the poll
   * timer, and its failure path used to return without arming anything — so one failed first page
   * froze that conversation for good, and the reader had to notice and click their way out of it
   * (S-52). Reusing `pollTimer` keeps cancellation and the hidden/foreground cadence in one place.
   */
  private scheduleLoadRetry() {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    if (this.running) {
      this.pollTimer = setTimeout(
        () => { void this.loadConversation(); },
        this.isDocumentHidden() ? HIDDEN_POLL_MS : FOREGROUND_POLL_MS
      );
    }
  }

  private publish(patch: Partial<ImSnapshot>) {
    const merged = { ...this.snapshot, ...patch };
    // Derived, so no caller has to remember to update it; kept referentially stable when
    // unchanged, because `useSyncExternalStore` hands this object straight to React.
    const summary = summarizeUpstream(merged.contactsUpstream, merged.messagesUpstream);
    // Cached rows can survive expiry. Retire their cards in the same snapshot as the prompt.
    if (!merged.accountId || summary.sessionExpired || this.renewal) {
      merged.toastSession = null;
    } else if (!this.snapshot.accountId || patch.contactsUpstream?.status === "ok" || this.snapshot.upstream.sessionExpired) {
      merged.toastSession ??= Symbol();
    }
    merged.upstream = sameUpstreamSummary(this.snapshot.upstream, summary)
      ? this.snapshot.upstream
      : summary;
    this.snapshot = merged;
    this.listeners.forEach(listener => listener());
  }

  private patchView(key: string, patch: Partial<ConversationViewState>) {
    const conversations = {
      ...this.snapshot.conversations,
      [key]: { ...(this.snapshot.conversations[key] || EMPTY_VIEW), ...patch },
    };
    this.conversationAccess.set(key, ++this.accessSequence);
    const keys = Object.keys(conversations);
    if (keys.length > MAX_CACHED_CONVERSATIONS) {
      keys
        .filter(candidate => candidate !== this.snapshot.selectedKey)
        .sort((left, right) =>
          (this.conversationAccess.get(left) ?? 0) - (this.conversationAccess.get(right) ?? 0)
        )
        .slice(0, keys.length - MAX_CACHED_CONVERSATIONS)
        .forEach(candidate => {
          delete conversations[candidate];
          this.conversationAccess.delete(candidate);
        });
    }
    this.publish({ conversations });
  }

  private updateContact(key: string, update: (contact: WeiboContact) => WeiboContact) {
    this.contactVersions.set(key, (this.contactVersions.get(key) || 0) + 1);
    this.publish({ contacts: this.snapshot.contacts.map(contact => {
      if (getContactConversationKey(contact) !== key) return contact;
      const next = update(contact);
      savePosition(this.snapshot.accountId, next, this.acknowledgedLatest.get(key) ?? "", this.retainedUnread.get(key));
      return next;
    }) });
  }

  private cancelSelection() {
    this.generation += 1;
    this.requests.forEach(request => request.abort());
    this.requests.clear();
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = null;
  }

  private begin(kind: RequestKind) {
    this.requests.get(kind)?.abort();
    const request = new AbortController();
    this.requests.set(kind, request);
    const generation = this.generation;
    return {
      request,
      current: () => this.running && !request.signal.aborted &&
        generation === this.generation && this.requests.get(kind) === request,
    };
  }

  start = () => {
    if (this.running) return;
    this.running = true;
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", this.handleVisibilityChange);
    }
    void this.refreshContacts();
  };

  stop = () => {
    this.running = false;
    this.cancelSelection();
    this.contactsRequest?.abort();
    if (this.contactsTimer) clearTimeout(this.contactsTimer);
    this.contactsTimer = null;
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", this.handleVisibilityChange);
    }
  };

  private resetAccount(message: string, code: string | null = null) {
    this.sessionEpoch += 1;
    this.renewal = null;
    this.cancelSelection();
    this.contactVersions.clear();
    this.mentionVersions.clear();
    this.acknowledgedLatest.clear();
    this.retainedUnread.clear();
    this.notified.clear();
    this.awaitingGroupNotice.clear();
    this.pendingGroupHistory.clear();
    this.conversationAccess.clear();
    this.accessSequence = 0;
    this.publish({ accountId: "", readVerification: null, contacts: [], selectedKey: null, conversations: {},
      contactsLoading: false, contactsError: message, contactsErrorCode: code,
      contactsUpstream: null, messagesUpstream: null });
  }

  /** A desktop credential change invalidates every outstanding response immediately. */
  sessionChanged = (loggedOut = false) => {
    this.contactsRequest?.abort();
    this.contactsRequest = null;
    if (this.contactsTimer) clearTimeout(this.contactsTimer);
    this.contactsTimer = null;
    this.resetAccount(loggedOut ? "尚未登录微博" : "", loggedOut ? "SESSION_MISSING" : null);
    if (!loggedOut) void this.refreshContacts();
    else this.scheduleContactsRefresh();
  };

  private handleFailure(error: unknown): string {
    const message = error instanceof Error ? error.message : "请求失败，请重试";
    if (isIdentityFailure(error)) {
      const code = error.code;
      const reset = () => {
        // A failed poll may race a contact refresh, including its group history lookups.
        this.contactsRequest?.abort();
        this.resetAccount(message, code);
      };
      if (code !== "SESSION_EXPIRED" || !this.renewSession(reset)) reset();
      else if (this.snapshot.toastSession) this.publish({ toastSession: null });
    }
    return message;
  }

  /**
   * An expired session is first handed to the desktop host, which can usually renew it the way
   * a browser would; only when that fails does the reader see the login prompt. Concurrent
   * failures share one renewal. Returns whether a renewal now decides the outcome.
   */
  private renewSession(onFailure: () => void): boolean {
    const renew = this.options.renewSession;
    const epoch = this.sessionEpoch;
    if (!this.renewal) {
      if (!renew || Date.now() - this.lastRenewalAt < SESSION_RENEWAL_COOLDOWN_MS) return false;
      this.lastRenewalAt = Date.now();
      this.renewal = renew().catch(() => false).finally(() => {
        if (this.sessionEpoch === epoch) this.renewal = null;
      });
      this.publish({ readVerification: "checking" });
    }
    void this.renewal.then((renewed) => {
      if (!this.running || epoch !== this.sessionEpoch) return;
      if (!renewed) {
        onFailure();
        return;
      }
      // The account is the same UID, so its state stays; only the failed reads are repeated.
      void this.refreshContacts();
      if (this.snapshot.selectedKey) void this.loadConversation();
    });
    return true;
  }

  refreshContacts = async () => {
    this.contactsRequest?.abort();
    if (this.contactsTimer) clearTimeout(this.contactsTimer);
    const request = new AbortController();
    this.contactsRequest = request;
    const capturedVersions = new Map(this.contactVersions);
    const wasEmpty = !this.snapshot.accountId;
    if (wasEmpty) this.publish({ contactsLoading: true, contactsError: null, contactsErrorCode: null });
    else if (this.snapshot.readVerification === "failed") this.publish({ readVerification: "checking" });
    try {
      const result = await transport.fetchContacts({ signal: request.signal });
      if (!this.running || request.signal.aborted || this.contactsRequest !== request) return;
      if (this.snapshot.accountId && result.accountId !== this.snapshot.accountId) {
        this.resetAccount("账号已切换，已清除旧会话状态");
      }
      const existing = new Map(this.snapshot.contacts.map(contact => [getContactConversationKey(contact), contact]));
      const previouslyRetained = new Map(this.retainedUnread);
      const restored = new Map<string, WeiboContact>();
      const retained = new Map<string, string>();
      const refreshedContacts = result.contacts.map(contact => {
        const key = getContactConversationKey(contact);
        let previous = existing.get(key);
        const group = contact.user.type === 2;
        this.forgetWithdrawn(key, contact.message);
        const custom = group && contactGroupRules(contact)?.mode === "custom";
        const desktopReminder = group ? previous?.desktopReminder ?? readDesktopReminder(result.accountId, String(contact.user.id)) : undefined;
        if (desktopReminder) contact = { ...contact, desktopReminder };
        if (!previous) {
          if (custom) contact = { ...contact, isMuted: true };
          const saved = readPosition(result.accountId, key);
          if (!saved) return contact;
          if (saved.readThrough) this.acknowledgedLatest.set(key, saved.readThrough);
          previouslyRetained.set(key, saved.countedPreview);
          // Never carry a name or message body over from another session.
          previous = { ...contact, unread_count: saved.count, hasMention: saved.mention,
            message: { id: saved.latest, isSelf: saved.countedPreview !== saved.latest } };
          restored.set(key, previous);
        }
        const changedDuringRequest = capturedVersions.get(key) !== this.contactVersions.get(key);
        const selected = key === this.snapshot.selectedKey;
        const previousId = getMessageId(previous.message);
        const summaryId = getMessageId(contact.message);
        const sameAcknowledgedMessage = this.acknowledgedLatest.get(key) === summaryId;
        const staleSummary = newerThan(previousId, summaryId);
        const keepSummary = changedDuringRequest || sameAcknowledgedMessage || staleSummary || (selected && !contact.bannerFilter);
        const incoming = !keepSummary && newerThan(summaryId, previousId) && !contact.message.isSelf &&
          !contact.message.summaryOnly && !excludedPreview(contact);
        // A preview proves one arrival. The list total can supplement that lower
        // bound, but a smaller total isn't a local read receipt.
        const minimum = previous.unread_count + (incoming ? 1 : 0);
        // Only a verified filter range can exclude multiple arrivals.
        if (minimum > contact.unread_count) {
          const countedId = previouslyRetained.get(key) ?? previousId;
          const filtered = contact.filteredUnread;
          const allFiltered = !keepSummary && filtered && filtered.count >= previous.unread_count &&
            /^\d+$/.test(countedId) && /^\d+$/.test(filtered.firstId) && BigInt(filtered.firstId) <= BigInt(countedId);
          const subtract = !keepSummary && !!countedId && countedId === summaryId && !previous.message.isSelf && !contact.message.isSelf &&
            !excludedPreview(previous) && excludedPreview(contact);
          const count = allFiltered ? contact.unread_count : minimum - (subtract ? 1 : 0);
          if (count) {
            retained.set(key, incoming ? summaryId : subtract ? "" : countedId);
            contact = { ...contact, unread_count: count, hasMention: previous.hasMention || contact.hasMention };
          }
        }
        if (changedDuringRequest) contact = { ...contact, bannerFilter: previous.bannerFilter };
        return { ...contact, isMuted: group ? custom || contact.isMuted : previous.isMuted,
          ...(changedDuringRequest && group ? { groupNotificationSetting: previous.groupNotificationSetting, isMuted: previous.isMuted } : {}),
          ...(keepSummary ? { message: !existing.has(key) && !staleSummary ? contact.message : previousId === summaryId && contact.message.groupNotice
            ? { ...previous.message, groupNotice: contact.message.groupNotice } : previous.message,
            unread_count: previous.unread_count, hasMention: previous.hasMention } : {}) };
      });
      const contacts = reconcileContacts(this.snapshot.contacts, refreshedContacts);
      this.retainedUnread = retained;
      for (const contact of contacts) {
        const key = getContactConversationKey(contact);
        if (existing.get(key) !== contact) {
          savePosition(result.accountId, contact, this.acknowledgedLatest.get(key) ?? "", retained.get(key));
        }
      }
      if (wasEmpty || !existing.size) {
        contacts.forEach(contact => this.notified.add(getContactConversationKey(contact) + ":" + getMessageId(contact.message)));
      }
      const nextUpstream = sameUpstreamState(this.snapshot.contactsUpstream, result.upstream)
        ? this.snapshot.contactsUpstream
        : result.upstream;
      // Local history masked the expiry; the banner already prompts, and a renewal may clear it.
      if (result.upstream.error?.code === "SESSION_EXPIRED") this.renewSession(() => {});
      // Cached contacts can identify a list without verifying a resumed session.
      const readVerification = this.renewal ? "checking" :
        result.upstream.status !== "ok" && (this.snapshot.readVerification || !this.snapshot.accountId) ? "failed" : null;
      if (this.snapshot.readVerification !== readVerification ||
          this.snapshot.accountId !== result.accountId || contacts !== this.snapshot.contacts ||
          (!this.snapshot.toastSession && result.upstream.status === "ok") ||
          this.snapshot.contactsLoading || this.snapshot.contactsError !== null ||
          this.snapshot.contactsErrorCode !== null || nextUpstream !== this.snapshot.contactsUpstream) {
        this.publish({ accountId: result.accountId, readVerification, contacts, contactsLoading: false,
          contactsError: null, contactsErrorCode: null, contactsUpstream: nextUpstream });
      }
      for (const contact of contacts) {
        const key = getContactConversationKey(contact);
        for (const [mid, groupNotice] of Object.entries(contact.groupNotices ?? {})) {
          const pending = this.awaitingGroupNotice.get(key + ":" + mid);
          if (pending) this.notify(contact, { ...pending.message, groupNotice }, pending.toastSession);
        }
      }
      if (this.snapshot.selectedKey && !contacts.some(contact => getContactConversationKey(contact) === this.snapshot.selectedKey)) {
        this.closeConversation();
      }
      // An empty pane is an intentional selection. All conversations still receive background reminders.
      if (!wasEmpty || restored.size) {
        for (const contact of contacts) {
          const key = getContactConversationKey(contact);
          const previous = existing.get(key) ?? restored.get(key);
          if (!previous || key === this.snapshot.selectedKey) continue;
          const latest = getMessageId(contact.message);
          const changed = latest !== getMessageId(previous.message);
          const local = contact.desktopReminder;
          const readHistory = contact.bannerFilter?.enabled || (local ? !local.enabled || local.members.length > 0 || local.keywords.length > 0 ||
            local.mentions || local.redPackets || local.airborne : contactGroupRules(contact)?.mode === "custom");
          const after = getMessageId(previous.message);
          const remind = !!readHistory && !restored.has(key);
          if (changed && !remind && !restored.has(key)) {
            const reported = result.contacts.find(row => getContactConversationKey(row) === key)?.unread_count;
            if (local || (reported && contact.unread_count > previous.unread_count)) this.notify(contact, contact.message);
          }
          // One summary may hide a burst. Reuse the reminder walk, pinning the count
          // before the first changed preview so a retry cannot add its preview twice.
          if (after !== "0" && newerThan(latest, after) && !this.pendingGroupHistory.has(key)) {
            this.pendingGroupHistory.set(key, { after, count: previous.unread_count, remind });
          }
          const pending = this.pendingGroupHistory.get(key);
          if (pending && result.upstream.status === "ok") {
            await this.reconcileHistory(contact, pending, request.signal);
            if (request.signal.aborted) return;
          }
        }
      }
    } catch (error) {
      if (!this.running || request.signal.aborted || this.contactsRequest !== request) return;
      const message = this.handleFailure(error);
      const code = error instanceof transport.ImTransportError ? error.code : null;
      // The renewal settles what the list shows; a prompt now would only flash.
      if (code === "SESSION_EXPIRED" && this.renewal) return;
      this.publish({ contactsLoading: false, contactsError: message, contactsErrorCode: code,
        readVerification: this.snapshot.readVerification ? "failed" : null });
    } finally {
      if (this.running && this.contactsRequest === request) {
        this.scheduleContactsRefresh();
      }
    }
  };

  private scheduleContactsRefresh() {
    if (this.contactsTimer) clearTimeout(this.contactsTimer);
    if (this.running) {
      this.contactsTimer = setTimeout(
        () => { void this.refreshContacts(); },
        this.isDocumentHidden() ? HIDDEN_CONTACTS_MS : FOREGROUND_CONTACTS_MS
      );
    }
  }

  closeConversation = () => {
    this.cancelSelection();
    this.publish({ selectedKey: null, messagesUpstream: null });
  };

  selectConversation = (key: string) => {
    if (!this.snapshot.contacts.some(contact => getContactConversationKey(contact) === key)) return;
    this.cancelSelection();
    this.conversationAccess.set(key, ++this.accessSequence);
    this.publish({ selectedKey: key });
    return this.loadConversation();
  };

  locateMessage = async (key: string, messageId: string) => {
    if (!this.snapshot.contacts.some(contact => getContactConversationKey(contact) === key)) {
      return "unavailable";
    }
    const initialLoad = this.snapshot.selectedKey === key ? undefined : this.selectConversation(key);
    const generation = this.generation;
    const selectionIsCurrent = () => this.running && this.generation === generation &&
      this.snapshot.selectedKey === key;
    await initialLoad;
    if (!selectionIsCurrent()) return "superseded";
    const view = this.snapshot.conversations[key];
    if (!view) return "unavailable";
    if (view.messages.some(message => getMessageId(message) === messageId)) return "found";
    if (view.loading || view.loadingHistory || view.searchExtending) return "loading";
    await this.extendHistory(500, page => page.some(message => getMessageId(message) === messageId));
    if (!selectionIsCurrent()) return "superseded";
    return this.snapshot.conversations[key].messages.some(message => getMessageId(message) === messageId)
      ? "found"
      : "unavailable";
  };

  locateQuote = async (reply: WeiboMessage, depth: number, signal: AbortSignal, onUpstream: () => void, reading?: WeiboMessage[]): Promise<string | null> => {
    const { selectedKey: key, accountId } = this.snapshot;
    if (!key || !accountId) return null;
    const generation = this.generation;
    const current = () => !signal.aborted && this.running && generation === this.generation &&
      this.snapshot.accountId === accountId && this.snapshot.selectedKey === key;
    const messages = () => reading ?? this.snapshot.conversations[key].messages;
    const replyId = getMessageId(reply);
    if (!current() || !messages().some(message => getMessageId(message) === replyId)) return null;

    const canReveal = (message: WeiboMessage) => {
      const contact = this.snapshot.contacts.find(candidate => getContactConversationKey(candidate) === key);
      return canRevealMessage(contact?.user.type === 2 ? contact.bannerFilter : undefined, message);
    };
    return navigateQuote(reply, {
      messages, current, canReveal,
      probe: (id, upstream, resolveReply) => {
        if (upstream) onUpstream();
        return transport.fetchQuoteRecord(accountId, key, id, upstream, resolveReply, signal);
      },
    }, depth);
  };

  setLike = async (messageId: string, selected: boolean) => {
    const { selectedKey: key, accountId } = this.snapshot;
    if (!accountId || !key?.startsWith("group:")) return;
    const epoch = this.sessionEpoch;
    const reactions = await transport.postLike(accountId, key, messageId, selected);
    const view = this.snapshot.conversations[key];
    if (!this.running || epoch !== this.sessionEpoch || !view) return;
    if (this.snapshot.selectedKey === key) {
      this.requests.get("poll")?.abort();
      this.schedulePoll();
    }
    this.patchView(key, { messages: view.messages.map(message =>
      getMessageId(message) === messageId ? { ...message, reactions } : message) });
  };

  sendMessage = async (message: transport.SendMessageRequest): Promise<void> => {
    if (!this.running || this.snapshot.accountId !== message.accountId ||
        this.snapshot.selectedKey !== message.conversationKey) {
      throw new Error("账号或会话已切换，请确认收件人");
    }
    const epoch = this.sessionEpoch;
    await transport.postMessage(message);
    if (!this.running || this.sessionEpoch !== epoch || this.snapshot.accountId !== message.accountId) return;
    if (this.snapshot.selectedKey === message.conversationKey) void this.poll();
    void this.refreshContacts();
  };

  loadConversation = async () => {
    const key = this.snapshot.selectedKey;
    if (!key || !this.snapshot.accountId) return;
    this.cancelSelection();
    const { request, current } = this.begin("load");
    const contact = this.snapshot.contacts.find(candidate => getContactConversationKey(candidate) === key)!;
    const openingUnread = contact.unread_count;
    const cached = this.snapshot.conversations[key];
    this.patchView(key, { ...EMPTY_VIEW, messages: cached?.messages ?? [], nextCursor: cached?.nextCursor ?? null,
      hasMoreHistory: cached?.hasMoreHistory ?? false, loading: true, initialUnreadCount: openingUnread });
    try {
      const result = await transport.fetchMessages({ ...parseConversationKey(key), count: 20,
        signal: request.signal, expectedAccountId: this.snapshot.accountId });
      if (!current()) return;
      const headIds = new Set(result.messages.map(getMessageId));
      const overlap = cached?.messages.some(message => headIds.has(getMessageId(message)));
      const messages = mergeMessages(overlap ? cached!.messages : [], result.messages);
      // Opening a conversation can reveal messages newer than the last inbox
      // preview. Advance the same cursor used by polling and read receipts.
      const currentContact = this.snapshot.contacts.find(row => getContactConversationKey(row) === key)!;
      const preview = getMessageId(currentContact.message);
      const newest = messages.at(-1);
      const pending = this.pendingGroupHistory.get(key);
      const incomingAfter = (after: string) => messages.filter(row => newerThan(getMessageId(row), after) &&
        !row.isSelf && !row.isRecalled && row.kind !== "recalled" && !row.summaryOnly &&
        !hidesBanner(currentContact.bannerFilter, row));
      const arrivals = newest && preview !== "0" ? incomingAfter(preview) : [];
      let initialUnreadCount = currentContact.unread_count;
      initialUnreadCount += arrivals.length;
      let counted = arrivals;
      if (pending && newest && !newerThan(preview, getMessageId(newest)) &&
          result.upstream.status === "ok" &&
          (!result.hasMore || result.messages.some(row => !newerThan(getMessageId(row), pending.after)))) {
        counted = incomingAfter(pending.after);
        initialUnreadCount = Math.max(initialUnreadCount, pending.count + counted.length);
        this.pendingGroupHistory.delete(key);
      }
      if (newest && (newerThan(getMessageId(newest), preview) || counted.length)) {
        if (counted.length) this.retainedUnread.set(key, getMessageId(counted[counted.length - 1]));
        this.updateContact(key, row => ({
          ...row,
          message: newerThan(getMessageId(newest), preview) ? newest : row.message,
          unread_count: initialUnreadCount,
          hasMention: row.hasMention || counted.some(m => isMessageMention(m)),
        }));
      }
      // Keep the older cursor only when the two windows join; never page across an unseen gap.
      const keepTail = overlap && result.hasMore && cached?.nextCursor && result.nextCursor &&
        /^\d+$/.test(cached.nextCursor) && /^\d+$/.test(result.nextCursor) && BigInt(cached.nextCursor) < BigInt(result.nextCursor);
      this.publish({ messagesUpstream: result.upstream });
      const target = initialUnreadCount || currentContact.hasMention ? preview : null;
      this.patchView(key, { messages, loading: false, awaitingBodyId: pendingBody(target, result.messages, result.upstream),
        hasMoreHistory: keepTail ? cached.hasMoreHistory : result.hasMore,
        nextCursor: keepTail ? cached.nextCursor : result.nextCursor, initialUnreadCount, openingLatestId: initialUnreadCount > 0 && messages.length
          ? getMessageId(messages[messages.length - 1]) : null });
      this.schedulePoll();
    } catch (error) {
      if (!current()) return;
      const message = this.handleFailure(error);
      // `handleFailure` may have reset the account, which drops the selection entirely; there is
      // then no conversation left to retry.
      if (!current()) return;
      this.patchView(key, { loading: false, error: message });
      this.scheduleLoadRetry();
    }
  };

  loadHistory = async () => {
    const key = this.snapshot.selectedKey;
    const view = key ? this.snapshot.conversations[key] : null;
    if (!key || !view || view.loading || view.loadingHistory || view.searchExtending ||
        !view.hasMoreHistory || !view.nextCursor) return;
    const cursor = view.nextCursor;
    const { request, current } = this.begin("history");
    this.patchView(key, { loadingHistory: true });
    try {
      const result = await transport.fetchMessages({ ...parseConversationKey(key), maxMid: cursor,
        signal: request.signal, expectedAccountId: this.snapshot.accountId });
      if (!current()) return;
      this.publish({ messagesUpstream: result.upstream });
      this.patchView(key, { messages: mergeMessages(this.snapshot.conversations[key].messages, result.messages),
        loadingHistory: false, error: null, hasMoreHistory: result.hasMore && result.nextCursor !== cursor,
        nextCursor: result.nextCursor });
    } catch (error) {
      if (!current()) return;
      const message = this.handleFailure(error);
      if (current()) this.patchView(key, { loadingHistory: false, error: message });
    }
  };

  /**
   * Pull older pages until at least `targetCount` messages have been appended, or history runs out,
   * so an in-conversation search can widen the window it searches over.
   *
   * Re-entrancy: a call made while an extension is already running is a no-op — the running one owns
   * the cursor, and cancelling it would just refetch the same page. `loadHistory` is excluded the
   * same way, so the two never share a cursor. The view is patched after every page, so the reader
   * watches the searched window grow. A page failure ends the run with `searchExtendError` set and
   * keeps everything fetched so far; it deliberately does not set the conversation-level `error`,
   * which the message pane renders as a load failure.
   *
   * Per ADR-0001 a run that is aborted or outlives its conversation writes nothing at all, so a
   * cancelled run can leave `searchExtending` true on the conversation it was serving; re-selecting
   * that conversation resets the whole view from EMPTY_VIEW.
   */
  extendHistory = async (targetCount = 500, stopAfterPage?: (messages: WeiboMessage[], cursor: string | null) => boolean, signal?: AbortSignal) => {
    const key = this.snapshot.selectedKey;
    const view = key ? this.snapshot.conversations[key] : null;
    if (!key || !view || view.loading || view.loadingHistory || view.searchExtending ||
        !view.hasMoreHistory || !view.nextCursor) return;
    const { request, current } = this.begin("extend");
    const cancel = () => {
      if (!current()) return;
      request.abort();
      this.patchView(key, { searchExtending: false });
    };
    signal?.addEventListener("abort", cancel, { once: true });
    this.patchView(key, { searchExtending: true, searchExtendError: null });
    const pageBudget = Math.max(1, Math.ceil(targetCount / EXTEND_PAGE_SIZE)) * EXTEND_PAGE_BUDGET_FACTOR;
    let appended = 0;
    let pages = 0;
    try {
      while (!signal?.aborted && appended < targetCount && pages < pageBudget) {
        if (!current()) return;
        const active = this.snapshot.conversations[key];
        const cursor = active?.nextCursor;
        if (!active || !active.hasMoreHistory || !cursor) break;
        pages += 1;
        const result = await transport.fetchMessages({ ...parseConversationKey(key), maxMid: cursor,
          count: EXTEND_PAGE_SIZE, signal: request.signal, expectedAccountId: this.snapshot.accountId });
        if (!current()) return;
        const before = this.snapshot.conversations[key].messages;
        const messages = mergeMessages(before, result.messages);
        appended += messages.length - before.length;
        this.publish({ messagesUpstream: result.upstream });
        this.patchView(key, { messages, hasMoreHistory: result.hasMore && result.nextCursor !== cursor,
          nextCursor: result.nextCursor });
        if (stopAfterPage?.(result.messages, result.nextCursor)) break;
        if (signal && result.upstream.status !== "ok") throw new Error(result.upstream.error?.message || "无法加载更早的聊天记录。");
        if (signal && result.nextCursor && /^\d+$/.test(cursor) && /^\d+$/.test(result.nextCursor) &&
          BigInt(result.nextCursor) >= BigInt(cursor)) break;
      }
      if (!current()) return;
      this.patchView(key, { searchExtending: false });
    } catch (error) {
      if (!current()) return;
      const message = this.handleFailure(error);
      if (current()) this.patchView(key, { searchExtending: false, searchExtendError: message });
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  };

  private schedulePoll() {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    if (this.running) {
      this.pollTimer = setTimeout(
        () => { void this.poll(); },
        this.isDocumentHidden() ? HIDDEN_POLL_MS : FOREGROUND_POLL_MS
      );
    }
  }

  private async poll() {
    const key = this.snapshot.selectedKey;
    if (!key || !this.snapshot.conversations[key] || this.snapshot.conversations[key].loading) return;
    const { request, current } = this.begin("poll");
    const { toastSession } = this.snapshot;
    try {
      const { id, isGroup } = parseConversationKey(key);
      const result = await transport.fetchPoll({ activeId: id, isGroup, sinceTime: 0,
        signal: request.signal, expectedAccountId: this.snapshot.accountId });
      if (!current()) return;
      const before = this.snapshot.conversations[key].messages;
      const previousRows = new Map(before.map(message => [getMessageId(message), message]));
      const incoming = mergeMessages([], result.newMessages);
      incoming.forEach(message => this.forgetWithdrawn(key, message));
      const priorContact = this.snapshot.contacts.find(contact => getContactConversationKey(contact) === key);
      const activeView = this.snapshot.conversations[key];
      const awaitingBodyId = pendingBody(activeView.awaitingBodyId, incoming, result.upstream);
      const fresh = incoming.filter(message => {
        // Rows filling the opening gap were already counted in the contact summary.
        if (activeView.awaitingBodyId && !newerThan(getMessageId(message), activeView.awaitingBodyId)) return false;
        const prior = previousRows.get(getMessageId(message));
        return !prior || (priorContact?.bannerFilter?.enabled && prior.summaryOnly && !message.summaryOnly);
      });
      const messages = mergeMessages(before, incoming);
      const upstreamChanged = !sameUpstreamState(this.snapshot.messagesUpstream, result.upstream);
      if (messages !== before || activeView.error !== null || upstreamChanged || awaitingBodyId !== activeView.awaitingBodyId) {
        this.publish({
          messagesUpstream: upstreamChanged ? result.upstream : this.snapshot.messagesUpstream,
          conversations: {
            ...this.snapshot.conversations,
            [key]: { ...activeView, messages, awaitingBodyId, error: null },
          },
        });
      }
      const received = fresh.filter(message => !message.isSelf && !message.isRecalled && message.kind !== "recalled" &&
        !hidesBanner(priorContact?.bannerFilter, message));
      const summaryId = priorContact && getMessageId(priorContact.message);
      const uncounted = priorContact && summaryId && /^\d+$/.test(summaryId)
        ? received.filter(message => newerThan(getMessageId(message), summaryId) ||
            (getMessageId(message) === summaryId && priorContact.message.summaryOnly)) : received;
      if (fresh.length) {
        if (uncounted.length) this.retainedUnread.set(key, getMessageId(uncounted[uncounted.length - 1]));
        const mentioned = uncounted.some(message => isMessageMention(message));
        if (mentioned) this.mentionVersions.set(key, (this.mentionVersions.get(key) || 0) + 1);
        this.updateContact(key, contact => ({ ...contact,
          message: newerThan(getMessageId(contact.message), getMessageId(messages[messages.length - 1]))
            ? contact.message : messages[messages.length - 1], unread_count: contact.unread_count + uncounted.length,
          hasMention: contact.hasMention || mentioned }));
        const contact = this.snapshot.contacts.find(candidate => getContactConversationKey(candidate) === key)!;
        uncounted.forEach(message => this.notify(contact, message, toastSession));
      }
      const currentContact = this.snapshot.contacts.find(candidate => getContactConversationKey(candidate) === key);
      if (currentContact) {
        for (const message of incoming) {
          const pending = this.awaitingGroupNotice.get(key + ":" + (message.mid ?? message.id));
          if (message.groupNotice && pending) this.notify(currentContact, message, pending.toastSession);
        }
      }
    } catch (error) {
      if (!current()) return;
      const message = this.handleFailure(error);
      if (current()) this.patchView(key, { error: message });
    } finally {
      if (current()) this.schedulePoll();
    }
  }

  acknowledge = async (manual = false) => {
    const { accountId, selectedKey: key } = this.snapshot;
    if (!this.running || !accountId || this.snapshot.readVerification || this.snapshot.upstream.sessionExpired) return;
    const view = key ? this.snapshot.conversations[key] : null;
    const contact = this.snapshot.contacts.find(candidate => getContactConversationKey(candidate) === key);
    if (!key || !view?.messages.length || waitingForReadBody(view) || !contact || view.loading || view.error || view.readState === "pending" ||
        (!manual && view.readState === "error") || (!contact.unread_count && !contact.hasMention) ||
        typeof document === "undefined" || document.visibilityState !== "visible") return;
    const unreadSnapshot = contact.unread_count;
    const mentionSnapshot = this.mentionVersions.get(key) || 0;
    const latestId = getMessageId(contact.message);
    const { request, current } = this.begin("read");
    this.patchView(key, { readState: "pending", readError: null });
    try {
      await transport.postRead({ ...parseConversationKey(key), signal: request.signal,
        expectedAccountId: accountId });
      if (!current()) return;
      this.acknowledgedLatest.set(key, latestId);
      this.pendingGroupHistory.delete(key);
      this.retainedUnread.delete(key);
      this.updateContact(key, latest => ({ ...latest,
        unread_count: Math.max(0, latest.unread_count - unreadSnapshot),
        hasMention: (this.mentionVersions.get(key) || 0) > mentionSnapshot && latest.hasMention }));
      this.patchView(key, { readState: "acknowledged", readError: null });
    } catch (error) {
      if (!current()) return;
      const message = this.handleFailure(error);
      if (current()) this.patchView(key, { readState: "error", readError: message });
    }
  };

  markCurrentConversationAsRead = () => this.acknowledge(true);

  private async reconcileHistory(contact: WeiboContact, pending: { after: string; count: number; remind: boolean }, signal: AbortSignal) {
    const { after: baseline, remind } = pending;
    const { accountId: account, toastSession } = this.snapshot;
    const key = getContactConversationKey(contact);
    const latest = getMessageId(contact.message);
    if (!/^\d+$/.test(latest) || BigInt(latest) <= BigInt(baseline)) {
      this.pendingGroupHistory.delete(key);
      return;
    }
    // maxMid is exclusive. Include the latest full message: the summary can omit its sender or text.
    const fresh: WeiboMessage[] = [];
    let cursor = String(BigInt(latest) + BigInt(1));
    try {
      for (let index = 0; ; index++) {
        // Bound background work after long offline stretches. A partial window
        // still establishes a lower bound. Existing custom reminders need every page.
        if (!remind && index === 3) break;
        const page = await transport.fetchMessages({ ...parseConversationKey(key), count: 100, maxMid: cursor,
          signal, expectedAccountId: account });
        if (signal.aborted || account !== this.snapshot.accountId || !this.running) return;
        if (isSessionFailureCode(page.upstream.error?.code)) {
          this.publish({ toastSession: null });
          return;
        }
        if (page.upstream.status !== "ok") return;
        let reached = false;
        for (const message of page.messages) {
          this.forgetWithdrawn(key, message);
          const id = getMessageId(message);
          if (!/^\d+$/.test(id)) continue;
          if (BigInt(id) <= BigInt(baseline)) reached = true;
          else if (BigInt(id) <= BigInt(latest)) fresh.push(message);
        }
        if (reached || !page.hasMore) break;
        if (!page.nextCursor || !/^\d+$/.test(page.nextCursor) || BigInt(page.nextCursor) >= BigInt(cursor)) return;
        cursor = page.nextCursor;
      }
      const current = this.snapshot.contacts.find(candidate => getContactConversationKey(candidate) === key);
      if (!current || this.pendingGroupHistory.get(key) !== pending ||
          getMessageId(current.message) !== latest) return;
      if (current.bannerFilter?.enabled && current.bannerFilter.keys.length &&
          (fresh.some(message => message.summaryOnly) || !fresh.some(message => getMessageId(message) === latest))) return;
      const rows = mergeMessages(current.bannerFilter?.enabled ? [] : [contact.message], fresh);
      const arrivals = rows.filter(row => !row.isSelf && !row.isRecalled && row.kind !== "recalled" &&
        !row.summaryOnly && !hidesBanner(current.bannerFilter, row));
      const total = pending.count + arrivals.length;
      const mention = arrivals.some(row => isMessageMention(row));
      if (arrivals.length && (total > current.unread_count || (mention && !current.hasMention))) {
        this.retainedUnread.set(key, getMessageId(arrivals[arrivals.length - 1]));
        this.updateContact(key, row => ({ ...row, unread_count: Math.max(total, row.unread_count),
          hasMention: row.hasMention || mention }));
      }
      if (remind && key !== this.snapshot.selectedKey) rows.forEach(message => this.notify(current, message, toastSession));
      this.pendingGroupHistory.delete(key);
    } catch (error) {
      // This background lookup has no visible error channel. Wait for fresh contacts
      // before displaying any more cards, including the partial summary below.
      if (!signal.aborted && this.running && account === this.snapshot.accountId && isIdentityFailure(error)) {
        this.publish({ toastSession: null });
      }
    } finally {
      if (remind && !signal.aborted && this.running && account === this.snapshot.accountId && this.pendingGroupHistory.get(key) === pending) {
        const current = this.snapshot.contacts.find(candidate => getContactConversationKey(candidate) === key);
        if (current?.desktopReminder && !current.bannerFilter?.enabled) this.notify(current, contact.message, toastSession, "partial-summary");
      }
    }
  }

  bannerFilterSaved = (accountId: string, id: string, filter: BannerFilter) => {
    if (accountId !== this.snapshot.accountId) return;
    this.updateContact("group:" + id, contact => ({ ...contact, bannerFilter: filter }));
    void this.refreshContacts();
  };

  saveDesktopReminder = (accountId: string, id: string, rule: DesktopGroupReminder) => {
    const key = "group:" + id;
    if (accountId !== this.snapshot.accountId || !this.snapshot.contacts.some(contact => getContactConversationKey(contact) === key)) {
      throw new Error("群聊已不可用，请重新打开群通知");
    }
    writeDesktopReminder(accountId, id, rule);
    for (const pending of this.awaitingGroupNotice.keys()) {
      if (pending.startsWith(key + ":")) this.awaitingGroupNotice.delete(pending);
    }
    this.updateContact(key, contact => ({ ...contact, desktopReminder: rule }));
    this.options.onToast({ title: "群通知", body: "已保存到这台设备" });
  };

  toggleMute = (key: string, muted?: boolean, setting?: string) => {
    const contact = this.snapshot.contacts.find(candidate => getContactConversationKey(candidate) === key);
    if (!contact) return;
    this.updateContact(key, current => ({ ...current, isMuted: muted ?? !current.isMuted,
      ...(setting !== undefined ? { groupNotificationSetting: setting } : {}) }));
    const title = this.options.privacyMode ? (contact.user.type === 2 ? "群通知" : "私信通知") : contact.user.name;
    const body = muted !== undefined ? "群通知设置已保存" : contact.isMuted ? "已恢复此会话消息提醒" : "已开启此会话免打扰";
    this.contactToast(title, body);
  };

  private contactToast(title: string, body: string, isMention?: boolean) {
    const { toastSession } = this.snapshot;
    if (toastSession) this.options.onToast({ title, body, isMention, toastSession });
  }

  private forgetWithdrawn(key: string, message: WeiboMessage) {
    if (message.kind === "recalled" || message.isRecalled) {
      this.awaitingGroupNotice.delete(key + ":" + (message.mid ?? message.id));
    }
  }

  private notify(contact: WeiboContact, message: WeiboMessage, toastSession = this.snapshot.toastSession, source?: "partial-summary") {
    if (hidesBanner(contact.bannerFilter, message)) return;
    const identity = getContactConversationKey(contact) + ":" + getMessageId(message);
    if (this.notified.has(identity) || message.isSelf || message.kind === "recalled" || message.isRecalled) return;
    const mention = isMessageMention(message);
    const settings = this.options.settings;
    const rules = contactGroupRules(contact);
    const notice = contact.groupNotices?.[String(message.mid ?? message.id)] ?? message.groupNotice;
    const exception = matchesDesktopReminder(contact.desktopReminder, message) ? "特别提醒" : rules ? groupException(rules, notice ? { ...message, groupNotice: notice } : message) : null;
    const allowedMention = mention && (rules?.mode !== "custom" || rules.mentions);
    // An incomplete summary may omit the sender, a mention, or a server marker. Only
    // consume it when it identifies a positive hit; a later full history can still notify.
    if (source === "partial-summary" && (!getMessageSenderId(message) ||
        (!allowedMention && !exception && (rules?.mode !== "all" || settings.notifyOnMentionOnly || settings.doNotDisturb)))) return;
    const markerKey = getContactConversationKey(contact) + ":" + (message.mid ?? message.id);
    if (!allowedMention && !exception && !notice && rules?.mode === "custom" &&
        !settings.notifyOnMentionOnly && !settings.doNotDisturb && (rules.special || rules.airborne || rules.redPackets)) {
      this.awaitingGroupNotice.set(markerKey, { message, toastSession });
      if (this.awaitingGroupNotice.size > 256) this.awaitingGroupNotice.delete(this.awaitingGroupNotice.keys().next().value!);
      return;
    }
    this.awaitingGroupNotice.delete(markerKey);
    this.notified.add(identity);
    if (this.notified.size > 2000) this.notified.delete(this.notified.values().next().value!);
    if (!allowedMention && (settings.notifyOnMentionOnly || settings.doNotDisturb ||
        ((rules ? rules.mode !== "all" : contact.isMuted) && !exception))) return;
    const title = this.options.privacyMode ? "微博私信" : contact.user.name;
    const body = this.options.privacyMode ? "收到一条新消息" : `${exception ? "[" + exception + "] " : ""}${message.sender_screen_name || "用户"}: ${message.content || message.text || "[图片]"}`;
    if (!toastSession || toastSession !== this.snapshot.toastSession) return;
    if (settings.soundEnabled) playMessageSound();
    if (settings.desktopNotification) notifyDesktop(title, { body, tag: identity });
    this.contactToast(title, body, mention);
  }
}
