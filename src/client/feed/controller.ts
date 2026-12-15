import { mergePosts, newestFirst, type FeedPosition } from "@/domain/feed";
import type { FeedPage, FeedResponse } from "@/types/feed";

const CHECK_INTERVAL = 90_000;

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

async function fetchPage(accountId: string, authorId: string, cursor: string | null, signal: AbortSignal) {
  const params = new URLSearchParams({ accountId });
  if (authorId) params.set("uid", authorId);
  if (cursor) params.set("cursor", cursor);
  const response = await fetch("/api/weibo/feed?" + params, { signal, cache: "no-store" });
  if (response.status === 401) throw new FeedError("请重新登录微博后查看动态", true);
  if (response.status === 409) throw new FeedError("账号已切换，请重新打开动态");
  if (!response.ok) throw new FeedError("微博暂时无法加载，请稍后重试");
  const data: FeedResponse = await response.json();
  if (!data.ok || data.accountId !== accountId || !Array.isArray(data.posts)) throw new FeedError("微博返回的数据异常");
  return data;
}

/** One instance per signed-in account, with independent readers for authors.
 * A background check only updates the badge. It must never shift the reading position. */
export class FeedController {
  private state: FeedState = {
    posts: [], nextCursor: null, loaded: false, loading: null, unread: false, error: null, revision: 0,
  };
  private listeners = new Set<() => void>();
  private request: AbortController | null = null;
  private checking: AbortController | null = null;
  private seen: FeedPosition | null;
  private readonly key: string;
  private timer?: number;
  private nextCheck = 0;
  private running = false;
  private open = false;

  constructor(readonly accountId: string, readonly authorId = "") {
    this.key = "weibo-im.feed.seen." + accountId;
    this.seen = accountId && !authorId ? readPosition(this.key) : null;
  }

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
      const page = await fetchPage(this.accountId, this.authorId, kind === "older" ? this.state.nextCursor : null, request.signal);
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
      this.update({ posts, nextCursor: page.nextCursor, loaded: true, unread: false, loading: null, revision: this.state.revision + 1 });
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
