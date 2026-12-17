"use client";

import { usePrivacyMode } from "@/client/im/privacy";
import React, { useEffect, useMemo, useRef } from "react";
import { AlertCircle, ChevronsDown, RefreshCw, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { getMessageSenderName, getMessageTimestamp } from "@/domain/im/message";
import { getMessageSearchText, type SearchMatch } from "@/domain/im/search";
import { Spinner } from "@/components/ui/spinner";
import { cn, formatSmartTime } from "@/lib/utils";
import type { WeiboMessage } from "@/types/im";
import { MessagePreviewText } from "./MessageInlineText";
import { buildSearchSnippet, formatCoverageTime } from "./message-presentation";

/**
 * In-conversation keyword search.
 *
 * The interesting problem is not the matching — `searchLoadedMessages` does that — but that the
 * window being searched is only as deep as whatever history happens to be loaded. So the coverage
 * line is not decoration: it is the answer to "did it really not match, or have we simply not
 * looked that far back yet", and the extend control is how the reader widens the window.
 */

interface MessageSearchProps {
  messages: WeiboMessage[];
  query: string;
  matches: SearchMatch[];
  activeIndex: number;
  /** Input has changed and the cancellable debounce has not executed the latest query yet. */
  searching: boolean;
  /** There are more matches than the bounded result window contains. */
  resultsLimited: boolean;
  hasMoreHistory: boolean;
  searchExtending: boolean;
  searchExtendError: string | null;
  /** An ordinary load or history page is in flight; extending would fight it for the cursor. */
  busy: boolean;
  inputRef: React.RefObject<HTMLInputElement | null>;
  onQueryChange: (value: string) => void;
  onActiveIndexChange: (index: number) => void;
  onJump: (match: SearchMatch) => void;
  onExtendHistory?: () => void;
  onClose: () => void;
}

function senderLabel(message: WeiboMessage): string {
  if (message.isSelf) {
    return "我";
  }
  return getMessageSenderName(message) || "群成员";
}

export function MessageSearch({
  messages,
  query,
  matches,
  activeIndex,
  searching,
  resultsLimited,
  hasMoreHistory,
  searchExtending,
  searchExtendError,
  busy,
  inputRef,
  onQueryChange,
  onActiveIndexChange,
  onJump,
  onExtendHistory,
  onClose,
}: MessageSearchProps) {
  const privacy = usePrivacyMode();
  const listRef = useRef<HTMLDivElement>(null);
  const composing = useRef(false);
  const trimmedQuery = query.trim();

  // The array is oldest-first, so the head is the far edge of what has been searched.
  const coverageLabel = useMemo(() => {
    if (messages.length === 0) {
      return "";
    }
    return formatCoverageTime(getMessageTimestamp(messages[0]));
  }, [messages]);

  useEffect(() => {
    listRef.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.target !== inputRef.current || matches.length === 0) {
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      onActiveIndexChange((activeIndex + 1) % matches.length);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      onActiveIndexChange((activeIndex - 1 + matches.length) % matches.length);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      const target = matches[Math.max(0, activeIndex)];
      if (target) {
        onJump(target);
      }
    }
  };

  return (
    <div
      data-testid="message-search"
      role="search"
      aria-busy={searching}
      onKeyDown={handleKeyDown}
      className="flex flex-shrink-0 flex-col border-b border-border bg-surface-raised px-4 py-2"
    >
      <div className="flex items-center gap-2">
        <Search className="h-3.5 w-3.5 flex-shrink-0 text-muted-foreground" />
        <Input
          ref={inputRef}
          autoComplete="off"
          data-testid="message-search-input"
          value={query}
          autoFocus
          aria-label="搜索本会话消息"
          onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={() => { composing.current = false; }}
          onBlur={() => { composing.current = false; }}
          placeholder="搜索本会话消息（↑↓ 选择，回车跳转）"
          onChange={(event) => {
            onQueryChange(event.target.value);
          }}
          className={cn("h-7 flex-1 bg-card text-sm", privacy && "[-webkit-text-security:disc]")}
        />
        {trimmedQuery.length > 0 && (
          <span
            data-testid="message-search-count"
            className="flex flex-shrink-0 items-center gap-1 font-mono text-2xs text-muted-foreground"
          >
            {searching ? (
              <>
                <Spinner className="size-3 text-primary" />
                <span>搜索中...</span>
              </>
            ) : (
              <>{matches.length}{resultsLimited ? "+" : ""} 条匹配</>
            )}
          </span>
        )}
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          data-testid="message-search-close"
          aria-label="关闭搜索"
          title="关闭搜索 (Esc)"
          onClick={onClose}
        >
          <X className="h-3 w-3" />
        </Button>
      </div>

      <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
        <span data-testid="message-search-coverage" className="text-2xs text-muted-foreground">
          {coverageLabel ? "已加载消息最早至 " + coverageLabel
            : messages.length ? "仅搜索已加载的消息" : "当前会话还没有可搜索的消息"}
        </span>
        <Separator orientation="vertical" className="h-3" />
        <span className="font-mono text-2xs text-muted-foreground">
          已加载 {messages.length} 条
        </span>
        {hasMoreHistory ? (
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="message-search-extend"
            disabled={searchExtending || busy}
            onClick={() => {
              onExtendHistory?.();
            }}
          >
            {searchExtending ? (
              <>
                <Spinner className="size-3 text-primary" />
                <span>正在拉取更早消息...</span>
              </>
            ) : (
              <>
                <ChevronsDown className="h-3 w-3" />
                <span>继续搜索更早消息</span>
              </>
            )}
          </Button>
        ) : (
          <span data-testid="message-search-exhausted" className="text-2xs text-muted-foreground">
            没有更早的消息
          </span>
        )}
      </div>

      {searchExtendError && (
        <div
          data-testid="message-search-error"
          role="alert"
          className="mt-1.5 flex items-center justify-between gap-2 rounded-md border border-warning-border bg-warning-surface px-2 py-1 text-2xs text-warning"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <AlertCircle className="h-3.5 w-3.5 flex-shrink-0" />
            <span className="truncate">拉取更早消息失败: {searchExtendError}</span>
          </span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="message-search-retry"
            disabled={searchExtending || busy}
            onClick={() => {
              onExtendHistory?.();
            }}
          >
            <RefreshCw className="h-3 w-3" />
            <span>重试</span>
          </Button>
        </div>
      )}

      {trimmedQuery.length > 0 && (
        <ScrollArea className="mt-1.5 max-h-52 overflow-hidden rounded-lg border border-border bg-card">
          <div ref={listRef} data-testid="message-search-results" className="flex flex-col p-1">
            {searching ? (
              <span className="flex items-center justify-center gap-1.5 px-2 py-3 text-2xs text-muted-foreground">
                <Spinner className="size-3 text-primary" />
                正在搜索最新输入...
              </span>
            ) : matches.length === 0 ? (
              <span className="px-2 py-3 text-center text-2xs text-muted-foreground">
                当前已加载的消息中没有匹配项
              </span>
            ) : (
              matches.map((match, matchIndex) => {
                const message = messages[match.index];
                if (!message) {
                  return null;
                }
                const snippet = buildSearchSnippet(
                  getMessageSearchText(message),
                  match.ranges
                );
                const isActive = matchIndex === activeIndex;
                return (
                  <Button
                    key={match.messageId || String(match.index)}
                    type="button"
                    variant="ghost"
                    data-testid="message-search-result"
                    data-message-id={match.messageId}
                    data-active={isActive}
                    onClick={() => {
                      onActiveIndexChange(matchIndex);
                      onJump(match);
                    }}
                    className={cn(
                      "h-auto w-full flex-col items-start gap-0.5 px-2 py-1.5 text-left whitespace-normal",
                      isActive && "bg-muted"
                    )}
                  >
                    <span className="flex w-full items-center gap-1.5 font-mono text-3xs text-muted-foreground">
                      <span className="truncate font-sans">{privacy ? `匹配 ${matchIndex + 1}` : senderLabel(message)}</span>
                      <span>·</span>
                      <span>{formatSmartTime(message.time || message.created_at)}</span>
                    </span>
                    {!privacy && <span className="line-clamp-2 w-full text-xs font-normal text-foreground">
                      <MessagePreviewText text={snippet.text} ranges={snippet.ranges} />
                    </span>}
                  </Button>
                );
              })
            )}
            {!searching && resultsLimited && (
              <span
                data-testid="message-search-results-limited"
                className="px-2 py-2 text-center text-2xs text-muted-foreground"
              >
                仅显示最新 {matches.length} 条匹配，请输入更具体的关键词
              </span>
            )}
          </div>
        </ScrollArea>
      )}
    </div>
  );
}
