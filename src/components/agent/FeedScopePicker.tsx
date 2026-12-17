"use client";

import { Menu } from "@base-ui/react/menu";
import { Check, ChevronDown, Newspaper, Users } from "lucide-react";
import { usePrivacyMode } from "@/client/im/privacy";
import { feedIdentifiers, feedLabel, sameFeed, type FeedSource, type FeedTarget } from "@/domain/agent/feed";

interface Props {
  source: FeedSource;
  target: FeedTarget;
  disabled: boolean;
  onChange: (target: FeedTarget) => void;
}

const item = "flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-none data-highlighted:bg-accent data-highlighted:text-accent-foreground data-disabled:opacity-50";

export function FeedScopePicker({ source, target, disabled, onChange }: Props) {
  const privacy = usePrivacyMode();
  const { current, candidates } = source;
  const { accountId, authors = [] } = target;
  const home = { accountId, group: source.group };
  const label = feedLabel(target, privacy);
  // Keep selected authors available for removal after refreshing or switching groups.
  const options = [...candidates, ...authors.filter(a => !candidates.some(b => b.id === a.id))];
  const Icon = authors.length ? Users : Newspaper;
  return (
    <>
    <Menu.Root>
      <Menu.Trigger disabled={disabled} data-testid="agent-feed-scope" aria-label="选择微博范围" title={label}
        className="flex max-w-full items-center gap-1.5 rounded-md bg-accent px-2 py-1 text-xs font-medium text-accent-foreground hover:bg-muted">
        <Icon className="size-3.5 shrink-0" /><span className="truncate">{label}</span><ChevronDown className="size-3 shrink-0" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner side="top" align="start" sideOffset={6} className="z-50">
          <Menu.Popup className="max-h-[min(21rem,var(--available-height))] w-60 overflow-y-auto overscroll-contain rounded-lg border bg-popover p-1 text-popover-foreground shadow-lg outline-none">
            <Menu.Item className={item} onClick={() => onChange(home)}>
              <Newspaper className="size-3.5 shrink-0" />
              <span className="truncate">{feedLabel(home, privacy)}</span>
              {!authors.length && target.group?.id === home.group?.id && <Check className="ms-auto size-4 shrink-0 text-primary" />}
            </Menu.Item>
            <Menu.Separator className="my-1 h-px bg-border" />
            <div className="px-2 py-1 text-xs text-muted-foreground">选择博主 · 最多 5 位</div>
            {!options.length && <p className="px-2 py-1.5 text-xs text-muted-foreground">加载动态后可选择博主</p>}
            {options.map((author, index) => {
              const checked = authors.some(a => a.id === author.id);
              return (
                <Menu.CheckboxItem key={author.id} className={item} closeOnClick={false} checked={checked}
                  disabled={!checked && authors.length >= 5}
                  onCheckedChange={value => {
                    const next = value ? [...authors, author] : authors.filter(a => a.id !== author.id);
                    onChange(next.length ? { accountId, authors: next } : home);
                  }}>
                  <span className="flex size-3.5 shrink-0 items-center justify-center rounded border border-input">
                    <Menu.CheckboxItemIndicator><Check className="size-3.5 text-primary" /></Menu.CheckboxItemIndicator>
                  </span>
                  <span className="truncate">{privacy ? "博主 " + (index + 1) : author.name}</span>
                  {author.id === current.authors?.[0]?.id && <span className="ms-auto shrink-0 text-xs text-muted-foreground">当前</span>}
                </Menu.CheckboxItem>
              );
            })}
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
    {!sameFeed(feedIdentifiers(current), feedIdentifiers(target)) && (
      <button type="button" disabled={disabled} onClick={() => onChange(current)}
        title={feedLabel(current, privacy)}
        className="rounded-md px-1.5 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground">
        改用当前{current.authors ? "博主" : "动态"}
      </button>
    )}
    </>
  );
}
