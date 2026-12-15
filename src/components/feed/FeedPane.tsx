"use client";

import { useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowDown, ArrowLeft, ArrowUp, Bot, CircleAlert, ExternalLink, Newspaper, RefreshCw } from "lucide-react";
import { AskFeedAgent } from "@/client/agent/ask-feed";
import { FeedController } from "@/client/feed/controller";
import { usePrivacyMode } from "@/client/im/privacy";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import type { FeedAuthor } from "@/types/feed";
import { FeedCard } from "./FeedCard";
import { FeedGroups } from "./FeedGroups";

interface FeedPaneProps {
  author?: FeedAuthor;
  onAuthor: (author: FeedAuthor | null) => void;
  controller: FeedController;
  active: boolean;
  onClose: () => void;
  onLogin: () => void;
  loginPending: boolean;
}

export default function FeedPane(props: FeedPaneProps) {
  const { author } = props;
  useOpenFeed(props.controller, props.active);
  return (
    <>
      <FeedList {...props} author={undefined} active={props.active && !author} />
      {author && <AuthorFeed {...props} key={author.id} author={author} onClose={() => props.onAuthor(null)} />}
    </>
  );
}

function AuthorFeed(props: FeedPaneProps & { author: FeedAuthor }) {
  const [controller] = useState(() => new FeedController(props.controller.accountId, props.author.id));
  useEffect(() => controller.start(), [controller]);
  useOpenFeed(controller, props.active);
  return <FeedList {...props} controller={controller} />;
}

function useOpenFeed(controller: FeedController, active: boolean) {
  useEffect(() => {
    if (!active) return;
    // Only open a pane that made it to the screen, including during Strict Mode replay.
    const frame = requestAnimationFrame(() => controller.setOpen(true));
    return () => {
      cancelAnimationFrame(frame);
      controller.setOpen(false);
    };
  }, [controller, active]);
}

const PULL_THRESHOLD = 64;

function FeedList({ controller, author, active, onClose, onAuthor, onLogin, loginPending }: FeedPaneProps) {
  const privacy = usePrivacyMode();
  const askAgent = useContext(AskFeedAgent);
  const { posts, group, unread, error, nextCursor, loading, loaded, revision } =
    useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const scroller = useRef<HTMLDivElement>(null);
  const [pull, setPull] = useState(0);
  const startY = useRef<number | null>(null);
  const wheel = useRef({ at: 0, distance: 0 });
  const refreshing = loading === "refresh";
  const title = author ? (privacy ? "博主 · ****" : author.name) : "关注动态";
  const back = author ? "返回关注动态" : "返回聊天";

  useLayoutEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [revision]);

  function endPull(cancel = false) {
    if (!cancel && startY.current !== null && pull >= PULL_THRESHOLD && !loading) controller.refresh();
    startY.current = null;
    setPull(0);
  }

  return (
    <section aria-label={author ? "博主微博" : title} className={cn("@container min-h-0 flex-1 flex-col overflow-hidden bg-background", active ? "flex" : "hidden")}>
      <header className="flex h-[61px] shrink-0 items-center gap-1 border-b bg-card px-1.5 select-none @min-[420px]:gap-2 @min-[420px]:px-3">
        <Button size="icon-sm" variant="ghost" aria-label={back} title={back} onClick={onClose}><ArrowLeft /></Button>
        <h2 className={author ? "min-w-0 truncate font-semibold text-foreground" : "sr-only"}>{title}</h2>
        {!author && <FeedGroups accountId={controller.accountId} group={group} select={controller.selectGroup} />}
        <Button size="sm" variant="ghost" className="ms-auto px-1.5 text-muted-foreground" onClick={controller.refresh}
          title="刷新动态" aria-label="刷新动态" disabled={refreshing}>
          <RefreshCw className={refreshing ? "animate-spin" : undefined} /><span className="hidden @min-[560px]:inline">刷新</span>
        </Button>
        {askAgent && active && (
          <Button size="sm" variant="secondary" className="bg-accent px-1.5 text-accent-foreground hover:bg-accent/80"
            title="问 Agent" aria-label="问 Agent" data-testid="feed-ask-agent" onClick={askAgent}>
            <Bot /><span className="hidden @min-[480px]:inline">问 Agent</span>
          </Button>
        )}
      </header>
      {unread && !refreshing && <Button size="sm" variant="ghost" className="rounded-none border-b border-border bg-accent text-accent-foreground"
        onClick={controller.refresh}><ArrowUp />有新微博</Button>}
      {pull > 0 && <div role="status" className="flex shrink-0 items-center justify-center gap-1 overflow-hidden text-xs text-muted-foreground"
        style={{ height: Math.min(pull, 44) }}>
        <ArrowDown className={cn("size-4 transition-transform", pull >= PULL_THRESHOLD && "rotate-180")} />
        {pull >= PULL_THRESHOLD ? "松开刷新" : "下拉刷新"}
      </div>}
      {error && (
        <div role="alert" className="flex shrink-0 flex-wrap items-center justify-center gap-2 border-b bg-warning-surface px-3 py-2 text-xs text-warning">
          <CircleAlert className="size-4" />{error.message}
          <Button size="xs" variant="outline" onClick={error.login ? onLogin : error.older ? controller.older : controller.refresh}
            disabled={error.login && loginPending}>{error.login ? "登录微博" : "重试"}</Button>
          <a className="flex items-center gap-1 hover:underline" target="_blank" rel="noopener noreferrer"
            href={author ? "https://weibo.com/u/" + author.id : "https://weibo.com/"}>打开微博网页版<ExternalLink className="size-3" /></a>
        </div>
      )}
      <div key={group?.id ?? "all"} ref={scroller} data-testid="feed-scroll" className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
        style={{ touchAction: "pan-x pan-down pinch-zoom" }}
        onScroll={event => {
          const el = event.currentTarget;
          el.style.touchAction = el.scrollTop > 0 ? "auto" : "pan-x pan-down pinch-zoom";
          if (!loading && !error && nextCursor && el.scrollTop > 0 && el.scrollHeight - el.scrollTop - el.clientHeight < 240) controller.older();
        }}
        onPointerDown={event => {
          if (!event.currentTarget.contains(event.target as Node) ||
              !event.isPrimary || event.button !== 0 || event.currentTarget.scrollTop > 0 || loading) return;
          if (event.pointerType === "mouse" && (event.target as Element).closest("button,a,p,video")) return;
          startY.current = event.clientY;
        }}
        onPointerMove={event => {
          if (startY.current === null || !event.isPrimary) return;
          if (!event.buttons) { endPull(true); return; }
          const dy = event.clientY - startY.current;
          if (dy < -5 || event.currentTarget.scrollTop > 0) { endPull(true); return; }
          if (dy > 8 && !event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.setPointerCapture(event.pointerId);
          setPull(Math.max(0, dy));
        }}
        onPointerCancel={() => endPull(true)}
        onPointerLeave={event => { if (!event.currentTarget.hasPointerCapture(event.pointerId)) endPull(true); }}
        onPointerUp={() => endPull()}
        onLostPointerCapture={() => endPull(true)}
        onWheel={event => {
          const el = event.currentTarget;
          if (!el.contains(event.target as Node) || event.ctrlKey || loading || error) return;
          if (event.deltaY > 0 && el.scrollHeight <= el.clientHeight) controller.older();
          // Require a separate upward gesture once the top has already been reached.
          const now = performance.now();
          const previous = now - wheel.current.at > 250 ? 0 : wheel.current.distance;
          const distance = el.scrollTop > 0 || event.deltaY >= 0 || previous < 0 ? -1 :
            previous - event.deltaY * (event.deltaMode ? 16 : 1);
          wheel.current = { at: now, distance };
          if (distance >= 260) {
            wheel.current.distance = -1;
            controller.refresh();
          }
        }}>
        <div className="mx-auto min-h-full max-w-[680px] bg-card">
          {!loaded && !error && <div role="status" className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground"><Spinner />正在加载微博…</div>}
          {loaded && !posts.length && !error && <div className="flex flex-col items-center gap-3 py-20 text-sm text-muted-foreground">
            <Newspaper className="size-8" />
            {author ? "暂时没有可见微博" : group?.id === "special" ? "特别关注暂无动态" : group ? "这个分组暂无动态" : "暂时没有关注动态"}
          </div>}
          <div className="divide-y divide-border">
            {posts.map(post => <FeedCard key={post.id} post={post} accountId={controller.accountId} onAuthor={onAuthor} />)}
          </div>
          {loaded && !error && (nextCursor || posts.length > 0) && <div className="flex justify-center border-t py-5 text-xs text-muted-foreground">
            {nextCursor ? <Button size="sm" variant="ghost" disabled={!!loading} onClick={controller.older}>
              {loading === "older" ? <><Spinner />正在加载…</> : "加载更多微博"}
            </Button> : "已显示全部可见微博"}
          </div>}
        </div>
      </div>
    </section>
  );
}
