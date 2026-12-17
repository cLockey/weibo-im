"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowUpLeft, ChevronDown } from "lucide-react";
import { usePrivacyMode } from "@/client/im/privacy";
import { maskMessageMentions } from "@/domain/im/emoticon";
import { getQuoteLayers } from "@/domain/im/message-quote";
import { cn } from "@/lib/utils";
import type { MessageQuote } from "@/types/im";
import { MessagePreviewText } from "./MessageInlineText";

interface QuotePreviewProps {
  quote: MessageQuote;
  isSelf: boolean;
  knownNames?: readonly string[];
  onLocate: (depth: number, source?: HTMLButtonElement) => void;
}

export function QuotePreview({ quote, isSelf, knownNames, onLocate }: QuotePreviewProps) {
  const privacy = usePrivacyMode();
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  const excerpt = useRef<HTMLSpanElement>(null);
  const layers = getQuoteLayers(quote);
  const multiple = layers.length > 1;

  // Even a short excerpt can wrap past two lines when the user narrows the chat.
  useEffect(() => {
    const node = excerpt.current;
    if (!node || multiple || expanded) return;
    const observer = new ResizeObserver(() => setClipped(node.scrollHeight > node.clientHeight + 1));
    observer.observe(node);
    return () => observer.disconnect();
  }, [multiple, expanded, privacy, quote, knownNames]);

  return (
    <div className={cn("mt-1 max-w-[min(100%,24rem)] min-w-0 rounded-md border-l-2 border-primary/50 bg-muted text-xs text-foreground/75",
      isSelf ? "self-end" : "self-start")}>
      <div className={cn("divide-y divide-border/70", expanded && "max-h-[min(35vh,18rem)] overflow-y-auto overscroll-contain")}
        onWheel={event => {
          const list = event.currentTarget;
          if (list.scrollHeight > list.clientHeight) event.stopPropagation();
        }}>
        {(expanded ? layers : [quote]).map((layer, depth) => (
          <button type="button" key={depth} title="定位原消息" data-slot="message-quote"
            onClick={event => onLocate(depth, event.detail === 0 ? event.currentTarget : undefined)}
            className="group/quote flex w-full min-w-0 cursor-pointer items-start gap-1.5 px-2 py-1.5 text-left leading-5 hover:bg-foreground/5 hover:text-foreground focus-visible:outline-ring focus-visible:-outline-offset-2">
            <span ref={depth === 0 ? excerpt : undefined}
              className={cn("min-w-0 flex-1 whitespace-pre-wrap wrap-anywhere", !expanded && "line-clamp-2")}>
              {!privacy && layer.sender && <span className="font-medium text-foreground/80">{layer.sender}：</span>}
              {layer.placeholder ? "点击查看原消息"
                : <MessagePreviewText text={privacy ? maskMessageMentions(layer.text, knownNames) : layer.text} />}
            </span>
            <ArrowUpLeft aria-hidden className="mt-1 size-3 shrink-0 opacity-65 group-hover/quote:opacity-100" />
          </button>
        ))}
      </div>
      {(multiple || clipped || expanded) && (
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}
          className="flex w-full cursor-pointer items-center gap-1 px-2 pb-1.5 text-accent-foreground hover:underline focus-visible:outline-ring">
          {expanded ? "收起引用" : multiple ? "展开 " + layers.length + " 条引用" : "展开全文"}
          <ChevronDown aria-hidden className={cn("size-3.5", expanded && "rotate-180")} />
        </button>
      )}
    </div>
  );
}
