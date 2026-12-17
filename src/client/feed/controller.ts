import { mergePosts, newestFirst, type FeedPosition } from "@/domain/feed";
import type { FeedGroup, FeedPage, FeedResponse } from "@/types/feed";

const CHECK_INTERVAL = 90_000;
const GROUP_KEY = "weibo-im.feed.group.";

function savedGroup(accountId: string): FeedGroup | undefined {
  try {
    const id = localStorage.getItem(GROUP_KEY + accountId);
    if (id === "special") return { id, title: "特别关注" };
    if (id && /^[1-9]\d{0,18}$/.test(id)) return { id, title: "我的分组" };
  } catch { /* The reader still works without storage. */ }
}

function emptyState(group?: FeedGroup): FeedState {
  return { group, posts: [], nextCursor: null, loaded: false, loading: null, unread: false, error: null, revision: 0 };
}

type RequestKind = "refresh" | "older" | "check";
interface FeedState extends FeedPage {
  loaded: boolean;
  unread: boolean;
  loading: Exclude<RequestKind, "check"> | null;
  error: { message: string; login: boolean; older: boolean } | null;
  revision: number;
}

function readPosition(key: string): FeedPosition | null {
  try {
    const mark = JSON.parse(localStorage.getItem(key) ?? "null");
    if (mark && Number.isSafeInteger(mark.createdAt) && typeof mark.id === "string" && /^\d+$/.test(mark.id)) return mark;
  } catch { /* Browser storage may be unavailable. */ }
  return null;
}

class FeedError extends Error {
  constructor(message: string, readonly login = false) { super(message); }
}

async function fetchPage(accountId: string, authorId: string, groupId: string | undefined, cursor: string | null, signal: AbortSignal) {
  const params = new URLSearchParams({ accountId });
  if (authorId) params.set("uid", authorId);
  if (groupId) params.set("group", groupId);
  if (cursor) params.set("cursor", cursor);
  const response = await fetch("/api/weibo/feed?" + params, { signal, cache: "no-store" });
  if (response.status === 401) throw new FeedError("请重新登录微博后查看动态", true);
  if (response.status === 409) throw new FeedError("账号已切换，请重新打开动态");
  if (response.status === 404 && groupId) throw new FeedError(groupId === "special"
    ? "微博未返回特别关注分组，请在微博中确认已设置特别关注" : "找不到这个分组，请重新选择");
  if (!response.ok) throw new FeedError(groupId ? "分组动态暂时无法加载，请稍后重试" : "微博暂时无法加载，请稍后重试");
  const data: FeedResponse = await response.json();
  if (!data.ok || data.accountId !== accountId || data.group?.id !== groupId || !Array.isArray(data.posts)) {
    throw new FeedError("微博返回的数据异常");
  }
  return data;
}

/** One instance per signed-in account, with independent readers for authors.
 * A background check only updates the badge. It must never shift the reading position. */
export class FeedController {
  private state: FeedState;
  private listeners = new Set<() => void>();
  private request: AbortController | null = null;
  private checking: AbortController | null = null;
  private seen: FeedPosition | null;
  private timer?: number;
  private nextCheck = 0;
  private running = false;
  private open = false;

  constructor(readonly accountId: string, readonly authorId = "") {
    this.state = emptyState(accountId && !authorId ? savedGroup(accountId) : undefined);
    this.seen = accountId && !authorId ? readPosition(this.key) : null;
  }

  private get key() {
    const group = this.state.group;
    return "weibo-im.feed.seen." + this.accountId + (group ? "." + group.id : "");
  }

  selectGroup = (group?: FeedGroup) => {
    if (this.authorId || !this.accountId || group?.id === this.state.group?.id) return;
    window.clearTimeout(this.timer);
    this.request?.abort();
    this.checking?.abort();
    this.request = this.checking = null;
    this.state = emptyState(group);
    this.seen = readPosition(this.key);
    try {
      if (group) localStorage.setItem(GROUP_KEY + this.accountId, group.id);
      else localStorage.removeItem(GROUP_KEY + this.accountId);
    } catch { /* Keep the selection in memory. */ }
    this.refresh();
  };

  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private update(patch: Partial<FeedState>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach(listener => listener());
  }

  private scheduleCheck() {
    window.clearTimeout(this.timer);
    // Don't access the timeline until the reader has chosen to use it.
    if (!this.running || !this.seen || this.state.unread || document.hidden) return;
    this.timer = window.setTimeout(() => {
      if (!this.checking && this.state.loading !== "refresh") void this.load("check");
    }, Math.max(0, this.nextCheck - Date.now()));
  }

  start = () => {
    this.running = true;
    const onVisibility = () => this.scheduleCheck();
    this.scheduleCheck();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      this.running = false;
      window.clearTimeout(this.timer);
      document.removeEventListener("visibilitychange", onVisibility);
      this.request?.abort();
      this.request = null;
      this.checking?.abort();
      this.checking = null;
    };
  };

  setOpen = (open: boolean) => {
    this.open = open;
    if (open && this.accountId && !this.request && (!this.state.loaded || this.state.unread)) this.refresh();
  };

  refresh = () => { void this.load("refresh"); };
  older = () => { if (this.state.nextCursor && !this.request) void this.load("older"); };

  private remember(position: FeedPosition) {
    if (this.seen && newestFirst(position, this.seen) >= 0) return;
    this.seen = { id: position.id, createdAt: position.createdAt };
    try { localStorage.setItem(this.key, JSON.stringify(this.seen)); } catch { /* Keep it in memory. */ }
  }

  private async load(kind: RequestKind) {
    if (kind === "refresh") {
      this.request?.abort();
      this.checking?.abort();
    }
    const request = new AbortController();
    if (kind === "check") this.checking = request;
    else {
      this.request = request;
      this.update({ loading: kind, error: null });
    }
    try {
      const page = await fetchPage(this.accountId, this.authorId, this.state.group?.id,
        kind === "older" ? this.state.nextCursor : null, request.signal);
      if (request.signal.aborted) return;
      const posts = mergePosts(kind === "older" ? this.state.posts : [], page.posts);
      if (kind === "older") {
        // A page of ads, pinned or repeated rows may still lead to older posts.
        // Only a user scroll or button click will fetch the next page.
        const advanced = page.nextCursor !== this.state.nextCursor;
        this.update({ posts, nextCursor: advanced ? page.nextCursor : null, loading: null });
        return;
      }
      const first = posts[0];
      if (kind === "check" || !this.open) {
        if (first && this.seen && newestFirst(first, this.seen) < 0) this.update({ unread: true });
        if (kind !== "check") this.update({ loading: null });
        return;
      }
      if (!this.authorId) this.remember(first ?? { id: "0", createdAt: 0 });
      this.update({ posts, group: page.group, nextCursor: page.nextCursor, loaded: true, unread: false,
        loading: null, revision: this.state.revision + 1 });
    } catch (error) {
      if (request.signal.aborted || kind === "check") return;
      this.update({ loading: null, error: {
        message: error instanceof FeedError ? error.message : "网络连接失败，请稍后重试",
        login: error instanceof FeedError && error.login,
        older: kind === "older",
      } });
    } finally {
      if (this.request === request) this.request = null;
      if (this.checking === request) this.checking = null;
      if (kind !== "older" && !request.signal.aborted) {
        this.nextCheck = Date.now() + CHECK_INTERVAL;
        this.scheduleCheck();
      }
    }
  }
}
