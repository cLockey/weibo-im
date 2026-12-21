"use client";

import { memo, useEffect, useRef, useState } from "react";
import { ExternalLink, Heart, ImageOff, MessageCircle, Play, Repeat2, X } from "lucide-react";
import { MessageImageAccount, messageImageUrl } from "@/client/im/message-image";
import { usePrivacyMode } from "@/client/im/privacy";
import { useVisibleImage } from "@/client/im/useVisibleImage";
import { ImageViewerModal } from "@/components/im/ImageViewerModal";
import { MessageSegments } from "@/components/im/MessageSegments";
import { WeiboAvatar } from "@/components/im/WeiboAvatar";
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { maskMessageMentions, parseMessageTextRuns } from "@/domain/im/emoticon";
import { cn, formatSmartTime } from "@/lib/utils";
import type { FeedAuthor, FeedPost } from "@/types/feed";

interface FeedCardProps {
  accountId: string;
  post: FeedPost;
  onAuthor: (author: FeedAuthor) => void;
}

function PostText({ post, accountId }: Pick<FeedCardProps, "post" | "accountId">) {
  const [fullText, setFullText] = useState<string>();
  const [state, setState] = useState<"short" | "loading" | "expanded" | "error">("short");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function toggle() {
    if (fullText) {
      setState(state === "expanded" ? "short" : "expanded");
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    setState("loading");
    try {
      const params = new URLSearchParams({ accountId, id: post.id });
      const response = await fetch("/api/weibo/feed/longtext?" + params, { signal: controller.signal, cache: "no-store" });
      const result = await response.json();
      if (!response.ok || !result.ok || result.accountId !== accountId || typeof result.text !== "string" ||
          !result.text.trim()) throw new Error("Missing full text");
      if (controller.signal.aborted) return;
      setFullText(result.text);
      setState("expanded");
    } catch {
      if (!controller.signal.aborted) setState("error");
    }
  }

  const privacy = usePrivacyMode();
  const original = state === "expanded" && fullText ? fullText : post.text;
  const text = privacy ? maskMessageMentions(original) : original;
  return (
    <div className="wrap-anywhere">
      <MessageSegments messageId={post.id}
        segments={[{ kind: "text", text, runs: parseMessageTextRuns(text) }]} onOpenImage={() => {}}
        trailing={post.longText && <>
          <button type="button" onClick={toggle} disabled={state === "loading"} aria-expanded={state === "expanded"}
            className="ms-1 cursor-pointer text-sm font-medium text-accent-foreground hover:underline disabled:opacity-60">
            {state === "expanded" ? "收起" : state === "loading" ? "加载中…" : state === "error" ? "重试" : "展开全文"}
          </button>
          {state === "error" && <span role="status" className="ms-2 text-xs text-muted-foreground">
            全文加载失败，<a href={post.url} target="_blank" rel="noopener noreferrer" className="underline">查看原微博</a>
          </span>}
        </>} />
    </div>
  );
}

function Thumbnail({ src, fallback }: { src: string; fallback?: string }) {
  const { ref, visible } = useVisibleImage(true);
  const [failure, setFailure] = useState<"preview" | "all">();
  return (
    <span ref={ref} className="absolute inset-0 grid place-items-center">
      {failure === "all" ? <ImageOff className="size-5 opacity-50" /> : visible && (
        // eslint-disable-next-line @next/next/no-img-element -- Account-scoped Sina thumbnail.
        <img src={failure === "preview" ? fallback : src} alt="" decoding="async"
          onError={() => setFailure(!failure && fallback && fallback !== src ? "preview" : "all")}
          className="absolute inset-0 size-full object-cover transition-transform group-hover:scale-105" />
      )}
    </span>
  );
}

function PostImages({ images, accountId }: { images: FeedPost["images"]; accountId: string }) {
  const [selected, setSelected] = useState(-1);
  const single = images.length === 1;
  const pair = images.length === 2 || images.length === 4;
  return (
    <div className={cn("grid gap-1.5", single ? "max-w-sm" : pair ? "max-w-xs grid-cols-2" : "max-w-md grid-cols-3")}>
      {images.slice(0, 9).map(({ previewUrl, url }, i) => (
        <button type="button" key={url} aria-label={`查看图片 ${i + 1}`} onClick={() => setSelected(i)}
          className={cn("group relative cursor-zoom-in overflow-hidden rounded-lg bg-muted", single ? "aspect-4/3" : "aspect-square")}>
          <Thumbnail src={messageImageUrl({ kind: "url", url: previewUrl || url }, accountId)}
            fallback={messageImageUrl({ kind: "url", url }, accountId)} />
          {i === 8 && images.length > 9 && (
            <span className="absolute inset-0 grid place-items-center bg-black/45 text-lg font-medium text-white">+{images.length - 9}</span>
          )}
        </button>
      ))}
      {selected >= 0 && selected < images.length && (
        <MessageImageAccount value={accountId}>
          <ImageViewerModal images={images.map((image, i) => ({ id: String(i), source: { kind: "url", ...image } }))}
            index={selected} onSelect={id => setSelected(Number(id))} onClose={() => setSelected(-1)} />
        </MessageImageAccount>
      )}
    </div>
  );
}

function PostVideo({ video, url, accountId }: { video: FeedPost["videos"][number]; url: string; accountId: string }) {
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const poster = video.poster && messageImageUrl({ kind: "url", url: video.poster }, accountId);
  const style = "group relative grid aspect-video w-full max-w-md cursor-pointer place-items-center overflow-hidden rounded-xl bg-neutral-900 text-white";
  const preview = <>
    {poster && <Thumbnail src={poster} />}
    <span className="relative flex items-center gap-2 rounded-full bg-black/55 p-3 ring-1 ring-white/70">
      <Play aria-hidden className="size-5 fill-white" />
      {!video.url && <span className="pe-1 text-sm">在微博播放</span>}
    </span>
  </>;
  if (!video.url) return <a href={url} target="_blank" rel="noopener noreferrer" className={style}>{preview}</a>;
  return (
    <Dialog open={open} onOpenChange={value => { setOpen(value); setFailed(false); }}>
      <DialogTrigger type="button" aria-label="播放视频" className={style}>{preview}</DialogTrigger>
      {open && (
        <DialogContent aria-describedby={undefined} showCloseButton={false}
          className="w-fit max-w-[94vw] items-center gap-2 overflow-hidden border-0 bg-neutral-950 p-0 pb-2 text-white sm:max-w-[94vw]">
          <DialogTitle className="sr-only">微博视频</DialogTitle>
          {failed ? (
            <div role="alert" className="p-8 text-sm">视频加载失败，
              <a href={url} target="_blank" rel="noopener noreferrer" className="underline">去微博播放</a>
            </div>
          ) : (
            <video aria-label="微博视频" src={video.url} poster={poster} controls playsInline autoPlay
              className="max-h-[80dvh] max-w-[94vw] object-contain" onError={() => setFailed(true)} />
          )}
          <DialogClose type="button" aria-label="关闭视频" className="flex items-center gap-1 rounded-full bg-white/15 px-3 py-1.5 text-sm hover:bg-white/25">
            <X className="size-4" />关闭
          </DialogClose>
        </DialogContent>
      )}
    </Dialog>
  );
}

function PostContent({ post, accountId, onAuthor, quoted = false }: FeedCardProps & { quoted?: boolean }) {
  const privacy = usePrivacyMode();
  const { author } = post;
  const name = privacy ? "****" : author.name;
  return (
    <>
      <div className="flex items-center gap-3">
        <button type="button" aria-label={privacy ? "查看博主的微博" : `查看${name}的微博`}
          onClick={() => onAuthor(author)} className="flex min-w-0 cursor-pointer items-center gap-2.5 rounded-lg text-foreground hover:text-primary">
          <WeiboAvatar src={privacy ? undefined : author.avatar} name={privacy ? undefined : name} size={quoted ? "xs" : "default"} />
          <span className="truncate font-semibold">{name}</span>
        </button>
        <a href={post.url} target="_blank" rel="noopener noreferrer" aria-label="打开原微博" title="打开原微博"
          className="ms-auto flex shrink-0 items-center gap-1 py-1 text-2xs text-muted-foreground hover:text-primary">
          <time dateTime={new Date(post.createdAt).toISOString()}>{formatSmartTime(post.createdAt)}</time>
          <ExternalLink aria-hidden className="size-3.5" />
        </a>
      </div>
      {(post.text || post.longText) && <PostText post={post} accountId={accountId} />}
      {post.images.length > 0 && <PostImages images={post.images} accountId={accountId} />}
      {post.videos.map((video, index) => <PostVideo key={index} video={video} url={post.url} accountId={accountId} />)}
    </>
  );
}

const formatCount = new Intl.NumberFormat("zh-CN", { notation: "compact", maximumFractionDigits: 1 });

export const FeedCard = memo(function FeedCard({ post, accountId, onAuthor }: FeedCardProps) {
  return (
    <article className="min-w-0 space-y-3 px-4 py-5 text-base leading-relaxed text-foreground">
      <PostContent post={post} accountId={accountId} onAuthor={onAuthor} />
      {post.repost && (
        <blockquote aria-label="转发的微博" className="space-y-2.5 rounded-xl bg-secondary p-3 text-sm leading-relaxed text-secondary-foreground">
          <PostContent quoted post={post.repost} accountId={accountId} onAuthor={onAuthor} />
        </blockquote>
      )}
      <footer className="flex items-center gap-6 text-xs text-muted-foreground tabular-nums">
        <span className="flex items-center gap-1.5"><Repeat2 aria-hidden className="size-4" /><span className="sr-only">转发</span>{formatCount.format(post.reposts)}</span>
        <span className="flex items-center gap-1.5"><MessageCircle aria-hidden className="size-4" /><span className="sr-only">评论</span>{formatCount.format(post.comments)}</span>
        <span className="flex items-center gap-1.5"><Heart aria-hidden className="size-4" /><span className="sr-only">赞</span>{formatCount.format(post.likes)}</span>
      </footer>
    </article>
  );
});
