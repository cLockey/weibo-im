"use client";

import { usePrivacyMode } from "@/client/im/privacy";
import { hidesBanner } from "@/domain/im/banner-filter";

import React from "react";
import { ContextMenu } from "@base-ui/react/context-menu";
import { MessageActionMenu, menuItemStyle } from "./MessageActionMenu";
import { MessagePreviewText } from "./MessageInlineText";
import { cva, type VariantProps } from "class-variance-authority";
import {
  AlertCircle,
  Bell,
  BellOff,
  CloudOff,
  Eye,
  EyeOff,
  Newspaper,
  ChevronRight,
  ShieldCheck,
  LogIn,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Users,
  X,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyHeader } from "@/components/ui/empty";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";
import { Spinner } from "@/components/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  filterContacts,
  getContactConversationKey,
  getConversationPreview,
  getConversationTestId,
} from "@/domain/im/conversation";
import { getMessageSenderName } from "@/domain/im/message";
import { cn, formatConversationTime } from "@/lib/utils";
import { IMFilterType, WeiboContact } from "@/types/im";
import type { UpstreamSummary } from "@/client/im/controller";
import type { AccountProfileResponse } from "@/types/api";
import { WeiboAvatar } from "./WeiboAvatar";
import { resolveMessageKind } from "./message-presentation";

import { contactGroupRules, groupException, matchesDesktopReminder } from "@/domain/im/group-notifications";

interface ConversationListProps {
  feedActive: boolean;
  feedUnread: boolean;
  onToggleFeed: () => void;
  contacts: WeiboContact[];
  selectedKey: string | null;
  onSelectKey: (conversationKey: string | null) => void;
  onGroupSettings: (id: string, button: HTMLButtonElement) => void;
  filter: IMFilterType;
  onFilterChange: (nextFilter: IMFilterType) => void;
  searchQuery: string;
  onSearchChange: (nextQuery: string) => void;
  globalDnd: boolean;
  onTogglePrivacy: () => void;
  onToggleGlobalDnd: () => void;
  onOpenSettings: () => void;
  currentUser: AccountProfileResponse["profile"] | null;
  contactsLoading?: boolean;
  contactsError?: string | null;
  /** `SESSION_MISSING` / `SESSION_EXPIRED` turn the error banner into a login prompt. */
  contactsErrorCode?: string | null;
  onLogin?: () => void;
  loginPending?: boolean;
  /** Server served this read from the local store because Weibo was unreachable (ADR-0003). */
  upstream?: UpstreamSummary | null;
  onRetryContacts?: () => void;
}

const FILTER_ITEMS: { value: IMFilterType; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "unread", label: "未读" },
  { value: "group", label: "群聊" },
  { value: "dm", label: "私信" },
];

/** Solid unread pill. `Badge`'s own `destructive` is a tint, and an unread count has to shout. */
const UNREAD_BADGE_CLASSES =
  "h-4 min-w-4 shrink-0 px-1 font-bold bg-destructive text-destructive-foreground";

function formatSyncTime(unixSeconds: number): string {
  const syncedAt = new Date(unixSeconds * 1000);
  const time = syncedAt.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  const now = new Date();
  const sameDay = syncedAt.getFullYear() === now.getFullYear() &&
    syncedAt.getMonth() === now.getMonth() &&
    syncedAt.getDate() === now.getDate();
  if (sameDay) {
    return time;
  }
  return `${String(syncedAt.getMonth() + 1)}月${String(syncedAt.getDate())}日 ${time}`;
}

/**
 * Icon-only header action.
 *
 * The label is both the tooltip and the accessible name, so the two can never drift apart —
 * which is what happened while these were `<button title="...">` with no `aria-label` at all.
 */
function IconAction({
  label,
  pressed,
  onClick,
  className,
  children,
}: {
  label: string;
  pressed?: boolean;
  onClick: () => void;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={label}
            aria-pressed={pressed}
            onClick={onClick}
            className={cn("text-muted-foreground hover:text-foreground", className)}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

const listBannerVariants = cva("m-3 flex items-center gap-1.5 rounded-lg border p-2.5 text-sm", {
  variants: {
    tone: {
      warning: "border-warning-border bg-warning-surface text-warning",
      error: "justify-between gap-2 border-destructive/30 bg-destructive/10 text-destructive",
    },
  },
  defaultVariants: {
    tone: "warning",
  },
});

/** Session states the reader resolves by logging in, not by retrying. */
function isSessionFailure(code: string | null): boolean {
  return code === "SESSION_MISSING" || code === "SESSION_EXPIRED";
}

function ListBanner({
  className,
  tone,
  ...props
}: React.ComponentProps<"div"> & VariantProps<typeof listBannerVariants>) {
  return <div className={cn(listBannerVariants({ tone }), className)} {...props} />;
}

const ConversationRow = React.memo(function ConversationRow({
  contact,
  position,
  selected,
  onSelect,
  onGroupSettings,
}: {
  contact: WeiboContact;
  position: number;
  selected: boolean;
  onSelect: ConversationListProps["onSelectKey"];
  onGroupSettings: ConversationListProps["onGroupSettings"];
}) {
  const privacy = usePrivacyMode();
  const button = React.useRef<HTMLButtonElement>(null);
  const conversationKey = getContactConversationKey(contact);
  const isGroup = contact.user.type === 2;
  const hasUnread = contact.unread_count > 0;
  const rules = contactGroupRules(contact);
  const hidden = hidesBanner(contact.bannerFilter, contact.message);
  const reason = !hidden && !contact.message.isSelf && (!contact.message.kind || contact.message.kind === "chat") &&
    (matchesDesktopReminder(contact.desktopReminder, contact.message) ? "特别提醒" :
      (contact.desktopReminder ? undefined : contact.message.groupNotice) ?? (rules && groupException(rules, contact.message)));
  const previewSender = !hidden && isGroup && contact.message && resolveMessageKind(contact.message) === "chat"
    ? getMessageSenderName(contact.message)
    : "";

  const row = (
    <Button ref={button}
      type="button"
      variant="ghost"
      data-testid={getConversationTestId(isGroup, contact.user.id)}
      aria-pressed={selected}
      aria-label={privacy ? `${isGroup ? "群聊" : "私信"} ${position}${hasUnread ? `，未读 ${contact.unread_count} 条` : ""}` : undefined}
      onClick={() => onSelect(selected ? null : conversationKey)}
      className={privacy ? cn(
        "relative h-14 w-full rounded-xl p-2 hover:bg-surface-hover",
        selected && "bg-card shadow-2xs ring-2 ring-primary ring-inset hover:bg-card"
      ) : cn(
        // A row is a full-bleed strip, not a pill: the primitive's height, radius and centring
        // all have to give way, but its focus ring and hover states are worth keeping.
        "h-auto w-full items-start justify-start gap-3 rounded-none border-l-3 p-3 text-left font-normal whitespace-normal",
        selected
          ? "border-l-primary bg-card shadow-2xs hover:bg-card"
          : "border-l-transparent hover:bg-surface-hover"
      )}
    >
      <WeiboAvatar
        src={contact.user.avatar_large || contact.user.profile_image_url}
        name={contact.user.name}
        isGroup={isGroup}
        verified={contact.user.verified}
        verifiedType={contact.user.verified_type}
        size="lg"
      />

      {privacy ? (
        hasUnread && (
          <Badge data-testid="conversation-unread-badge" aria-hidden
            className={cn(UNREAD_BADGE_CLASSES, "absolute top-1 right-0.5 text-2xs tabular-nums ring-2 ring-secondary")}>
            {contact.unread_count}
          </Badge>
        )
      ) : (
      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex items-baseline justify-between gap-1">
          <span className="flex min-w-0 items-center gap-1">
            {isGroup && <Users className="size-3 shrink-0 text-muted-foreground" />}
            <span className="truncate text-sm font-semibold text-foreground">
              {contact.user.name}
            </span>
          </span>
          <span className="shrink-0 font-mono text-2xs text-muted-foreground">
            {formatConversationTime(contact.message?.time || contact.message?.created_at)}
          </span>
        </span>

        <span className="flex items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1.5 text-xs text-secondary-foreground">
            {contact.hasMention && (
              <Badge
                variant="outline"
                className="h-4 shrink-0 rounded-sm border-primary/40 bg-accent px-1.5 text-3xs font-bold text-accent-foreground"
              >
                有人@我
              </Badge>
            )}
            <span className="truncate">
              {reason && `[${reason}] `}
              {previewSender && `${previewSender}：`}
              {hidden ? (contact.message.summaryOnly ? "正在同步群消息…" : "已隐藏横幅")
                : <MessagePreviewText text={getConversationPreview(contact.message) || "发来了一条消息"} />}
            </span>
          </span>

          <span className="flex shrink-0 items-center gap-1.5">
            {(rules ? rules.mode !== "all" : contact.isMuted) && (
              <BellOff
                aria-label="免打扰已开启"
                className="size-3 text-muted-foreground"
              />
            )}
            {hasUnread && (
              <Badge
                data-testid="conversation-unread-badge"
                className={cn(UNREAD_BADGE_CLASSES, "text-2xs shadow-2xs")}
              >
                {contact.unread_count}
              </Badge>
            )}
          </span>
        </span>
      </span>
      )}
    </Button>
  );
  return <MessageActionMenu label="会话操作" trigger={row}>
    <ContextMenu.Item className={menuItemStyle} onClick={() => onSelect(conversationKey)}>打开会话</ContextMenu.Item>
    {isGroup && <ContextMenu.Item className={menuItemStyle} onClick={() => {
      if (button.current) onGroupSettings(String(contact.user.id), button.current);
    }}>群设置</ContextMenu.Item>}
  </MessageActionMenu>;
});

export const ConversationList = React.memo(function ConversationList({
  feedActive,
  feedUnread,
  onToggleFeed,
  contacts,
  selectedKey,
  onSelectKey,
  onGroupSettings,
  filter,
  onFilterChange,
  searchQuery,
  onSearchChange,
  globalDnd,
  onTogglePrivacy,
  onToggleGlobalDnd,
  onOpenSettings,
  currentUser,
  contactsLoading = false,
  contactsError = null,
  contactsErrorCode = null,
  onLogin,
  loginPending = false,
  upstream = null,
  onRetryContacts,
}: ConversationListProps) {
  const privacy = usePrivacyMode();
  const upstreamOffline = upstream?.offline;
  // A successful local-history envelope can still require reauthentication.
  // Preserve the error category instead of reducing all degraded reads to "offline".
  const upstreamErrorCode = upstream?.errorCode ?? null;
  const synced = upstream?.lastSyncedAt == null ? null : formatSyncTime(upstream.lastSyncedAt);
  const sessionFailureCode = isSessionFailure(contactsErrorCode)
    ? contactsErrorCode
    : isSessionFailure(upstreamErrorCode) ? upstreamErrorCode : null;
  const offlineMessage = upstreamErrorCode === "UPSTREAM_TIMEOUT" || upstreamErrorCode === "UPSTREAM_ERROR"
    ? "微博暂时无法连接，正在显示本地历史"
    : "微博请求未成功，正在显示本地历史";
  const totalCount = contacts.length;
  const unreadCount = contacts.reduce(
    (accumulator, contactItem) => accumulator + (contactItem.unread_count || 0),
    0
  );

  const displayedContacts = filterContacts(contacts, filter, searchQuery);
  const displayName = currentUser?.screen_name || currentUser?.name || "我的微博";

  return (
    <aside className="flex h-full w-full min-w-0 flex-col bg-secondary select-none">
      <div className="flex items-center justify-between border-b border-border p-3.5">
        <div className="flex h-8 min-w-0 items-center gap-2.5" data-testid="account-identity">
          {privacy ? <ShieldCheck className="size-5 shrink-0 text-primary" /> :
            <WeiboAvatar src={currentUser?.avatar} name={displayName} size="sm" />}
          <span className="truncate text-sm font-semibold text-foreground">{privacy ? "隐私模式" : displayName}</span>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <IconAction
            label={privacy ? "关闭隐私模式" : "开启隐私模式"}
            pressed={privacy}
            onClick={onTogglePrivacy}
            className={privacy ? "bg-primary/10 text-primary hover:text-primary" : undefined}
          >
            {privacy ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
          </IconAction>
          <IconAction
            label={globalDnd ? "关闭全局免打扰" : "开启全局免打扰"}
            onClick={onToggleGlobalDnd}
            className={
              globalDnd ? "bg-destructive/10 text-destructive hover:text-destructive" : undefined
            }
          >
            {globalDnd ? <BellOff className="size-3.5" /> : <Bell className="size-3.5" />}
          </IconAction>
          <IconAction label="通知与系统偏好设置" onClick={onOpenSettings}>
            <SlidersHorizontal className="size-3.5" />
          </IconAction>
        </div>
      </div>

      <div className="space-y-2 border-b border-border p-2.5">
        <Button type="button" variant="ghost" aria-label="关注动态" aria-pressed={feedActive}
          onClick={onToggleFeed}
          className={cn("h-9 w-full justify-start gap-2.5 px-2.5 text-sm hover:bg-surface-hover",
            feedActive && "bg-card font-semibold text-accent-foreground shadow-2xs hover:bg-card")}>
          <Newspaper className="size-4 text-primary" />
          关注动态
          {feedUnread && <span data-testid="feed-unread" role="status" aria-label="有新微博" className="size-2 rounded-full bg-destructive" />}
          <ChevronRight className={cn("ms-auto size-3.5 text-muted-foreground", feedActive && "rotate-90")} />
        </Button>
        <InputGroup className="bg-card shadow-2xs">
          <InputGroupAddon>
            <Search className="size-3.5 text-muted-foreground" />
          </InputGroupAddon>
          <InputGroupInput
            autoComplete="off"
            value={searchQuery}
            onChange={(event) => {
              onSearchChange(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                onSearchChange("");
              }
            }}
            aria-label="搜索会话"
            placeholder="搜索联系人、群聊或最近一条消息"
            // `Input` steps its own size up at `md`; the compact sidebar wants one fixed step.
            className={cn("text-sm md:text-sm", privacy && "[-webkit-text-security:disc]")}
          />
          {searchQuery && (
            <InputGroupAddon align="inline-end">
              <InputGroupButton
                size="icon-xs"
                aria-label="清空搜索"
                onClick={() => {
                  onSearchChange("");
                }}
                className="text-muted-foreground hover:text-foreground"
              >
                <X className="size-3.5" />
              </InputGroupButton>
            </InputGroupAddon>
          )}
        </InputGroup>
      </div>

      <ToggleGroup<IMFilterType>
        aria-label="会话筛选"
        value={[filter]}
        onValueChange={(nextValue) => {
          // Pressing the active tab again would otherwise clear the group and show nothing;
          // a filter bar always has exactly one selection.
          const [nextFilter] = nextValue;
          if (nextFilter) {
            onFilterChange(nextFilter);
          }
        }}
        className="w-full gap-1 rounded-none border-b border-border px-3 py-1.5"
      >
        {FILTER_ITEMS.map((item) => (
          <ToggleGroupItem
            key={item.value}
            value={item.value}
            size="xs"
            className="px-2.5 text-muted-foreground hover:text-foreground data-pressed:bg-card data-pressed:font-semibold data-pressed:text-foreground data-pressed:shadow-2xs data-pressed:hover:bg-card"
          >
            {item.value === "all" ? `全部 (${String(totalCount)})` : item.label}
            {item.value === "unread" && unreadCount > 0 && (
              <Badge className={cn(UNREAD_BADGE_CLASSES, "text-3xs")}>
                {unreadCount}
              </Badge>
            )}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>

      {upstreamOffline && !sessionFailureCode && (
        <ListBanner role="status" data-testid="upstream-offline" tone="warning">
          <CloudOff className="size-4 shrink-0" />
          <span className="truncate">{offlineMessage}{synced && `（上次同步于 ${synced}）`}</span>
        </ListBanner>
      )}

      {(contactsError || sessionFailureCode) &&
        (sessionFailureCode ? (
          /*
           * A missing or expired session is not an error the reader can retry their way out of —
           * it is a state with exactly one exit. So the banner becomes that exit, and says which
           * of the two states it is, rather than surfacing the upstream's English sentence.
           */
          <ListBanner role="alert" tone="warning" data-testid="session-prompt">
            <span className="flex min-w-0 items-center gap-1.5">
              <LogIn className="size-4 shrink-0" />
              <span className="truncate">
                {sessionFailureCode === "SESSION_EXPIRED" ? "登录已过期" : "尚未登录微博"}
              </span>
            </span>
            <Button
              type="button"
              size="xs"
              disabled={loginPending}
              onClick={onLogin}
              data-testid="session-login"
              className="shrink-0"
            >
              {loginPending ? <Spinner /> : <LogIn />}
              {loginPending ? "登录中" : "登录微博"}
            </Button>
          </ListBanner>
        ) : (
          <ListBanner role="alert" tone="error">
            <span className="flex min-w-0 items-center gap-1.5">
              <AlertCircle className="size-4 shrink-0" />
              <span className="truncate">{contactsError}</span>
            </span>
            {onRetryContacts && (
              <Button
                type="button"
                size="xs"
                onClick={onRetryContacts}
                className="shrink-0 bg-destructive text-destructive-foreground hover:bg-destructive/80"
              >
                <RefreshCw />
                重试
              </Button>
            )}
          </ListBanner>
        ))}

      <div className={cn(
        "flex-1 overflow-y-auto",
        privacy && displayedContacts.length > 0
          ? "grid grid-cols-[repeat(auto-fill,minmax(3.75rem,1fr))] content-start gap-1 p-2"
          : "divide-y divide-border"
      )}>
        {contactsLoading && contacts.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 p-8 text-sm text-muted-foreground">
            <Spinner className="size-5 text-primary" />
            <span>正在加载会话列表...</span>
          </div>
        ) : displayedContacts.length === 0 ? (
          <Empty className="p-8">
            <EmptyHeader>
              <EmptyDescription className="text-sm">没有符合条件的会话</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          displayedContacts.map((contact, index) => {
            const conversationKey = getContactConversationKey(contact);
            return (
              <ConversationRow
                key={conversationKey}
                contact={contact}
                position={index + 1}
                selected={conversationKey === selectedKey}
                onSelect={onSelectKey}
                onGroupSettings={onGroupSettings}
              />
            );
          })
        )}
      </div>

    </aside>
  );
});
