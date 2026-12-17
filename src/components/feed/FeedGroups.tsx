"use client";

import { Menu } from "@base-ui/react/menu";
import { Check, ChevronDown, RefreshCw, Star } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { usePrivacyMode } from "@/client/im/privacy";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import type { FeedGroup } from "@/types/feed";

interface Props {
  accountId: string;
  group?: FeedGroup;
  select: (group?: FeedGroup) => void;
}

const special = { id: "special", title: "特别关注" };
const tab = "flex h-8 shrink-0 items-center gap-1 rounded-lg px-1.5 text-xs font-medium text-muted-foreground hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring @min-[420px]:px-2.5 @min-[420px]:text-sm";
const selected = "bg-accent font-semibold text-accent-foreground hover:bg-accent";
const menuItem = "flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-none data-highlighted:bg-accent data-highlighted:text-accent-foreground";

export function FeedGroups({ accountId, group, select }: Props) {
  const privacy = usePrivacyMode();
  const custom = group && group.id !== special.id ? group : null;
  const [groups, setGroups] = useState<FeedGroup[] | "loading" | "error">("loading");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function load() {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setGroups("loading");
    try {
      const params = new URLSearchParams({ accountId });
      const response = await fetch("/api/weibo/feed/groups?" + params, { signal: controller.signal, cache: "no-store" });
      const payload = await response.json();
      if (!response.ok || !payload.ok || payload.accountId !== accountId || !Array.isArray(payload.groups)) {
        throw new Error("Group list unavailable");
      }
      if (!controller.signal.aborted) setGroups(payload.groups);
    } catch {
      if (!controller.signal.aborted) setGroups("error");
    }
  }

  return (
    <nav aria-label="关注分组" className="flex min-w-0 items-center gap-0.5">
      <button type="button" aria-pressed={!group} onClick={() => select()}
        className={cn(tab, !group && selected)}>全部关注</button>
      <button type="button" aria-pressed={group?.id === special.id} onClick={() => select(special)}
        className={cn(tab, group?.id === special.id && selected)}>
        <Star aria-hidden className={cn("hidden size-3.5 @min-[360px]:block", group?.id === special.id && "fill-current")} />
        特别关注
      </button>
      <Menu.Root onOpenChange={open => { if (open) void load(); else request.current?.abort(); }}>
        <Menu.Trigger aria-label="我的分组" className={cn(tab, "max-w-40 min-w-0 shrink", custom && selected)}>
          <span className="truncate">{custom ? (privacy ? "分组 · ****" : custom.title) : "分组"}</span>
          <ChevronDown aria-hidden className="size-3.5 shrink-0" />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner sideOffset={5} align="start" className="z-50">
            <Menu.Popup aria-label="我的分组"
              className="max-h-[min(22rem,var(--available-height))] w-52 overflow-y-auto overscroll-contain rounded-lg border bg-popover p-1 text-popover-foreground shadow-lg outline-none">
              <div className="px-2 py-1.5 text-xs text-muted-foreground">我的分组</div>
              {groups === "loading" ? (
                <div role="status" className="flex items-center gap-2 px-2 py-2 text-sm"><Spinner />正在读取分组…</div>
              ) : groups === "error" ? (
                <Menu.Item className={menuItem} closeOnClick={false} onClick={() => void load()}>
                  <RefreshCw className="size-3.5" />分组加载失败，重试
                </Menu.Item>
              ) : groups.length === 0 ? (
                <p className="px-2 py-2 text-sm text-muted-foreground">暂无自定义分组</p>
              ) : groups.map((item, index) => (
                <Menu.Item key={item.id} className={menuItem} onClick={() => select(item)}>
                  <span className="truncate">{privacy ? "分组 " + (index + 1) : item.title}</span>
                  {item.id === group?.id && <Check aria-hidden className="ms-auto size-4 shrink-0 text-primary" />}
                </Menu.Item>
              ))}
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
    </nav>
  );
}
