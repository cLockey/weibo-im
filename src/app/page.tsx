"use client";

import React, { Activity, useState, useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { FeedController } from "@/client/feed/controller";
import { feedAuthors, type FeedSource } from "@/domain/agent/feed";
import type { FeedAuthor } from "@/types/feed";
import dynamic from "next/dynamic";
import { IMFilterType, IMSettings, type WeiboMessage } from "@/types/im";
import { DEFAULT_SETTINGS } from "@/client/im/notifications";
import { PrivacyMode, readPrivacyMode, savePrivacyMode } from "@/client/im/privacy";
import { useImController } from "@/client/im/useImController";
import { useAccountProfile } from "@/client/im/useAccountProfile";
import { renewWeiboSession, startWeiboLogin, weiboLogout } from "@/client/desktop/login";
import { ConversationList } from "@/components/im/ConversationList";
import { MessagePane } from "@/components/im/MessagePane";
import { GroupSettings } from "@/components/im/GroupSettings";
import { desktopReminderDraft } from "@/domain/im/group-notifications";
import { MessageComposer, type ComposerActions } from "@/components/im/MessageComposer";
import { HistoryDialog } from "@/components/backup/HistoryDialog";
import { backupRequest } from "@/components/backup/api";
import { SettingsModal } from "@/components/im/SettingsModal";
import { NotificationToastContainer, ToastItem } from "@/components/im/NotificationToast";
import type { ConversationKey } from "@/types/api";

// The first layout uses this device's saved widths and expanded state.
const WorkspacePanels = dynamic(() => import("@/components/im/WorkspacePanels"), { ssr: false });
const FeedPane = dynamic(() => import("@/components/feed/FeedPane"), { ssr: false });

type HomeToast = ToastItem & { toastSession?: symbol };

/** The IM controller carries the key as a plain string; the agent API wants the union. */
function toConversationKey(value: string | null): ConversationKey | null {
  if (!value) {
    return null;
  }
  return value.startsWith("group:") || value.startsWith("dm:") ? (value as ConversationKey) : null;
}

export default function Home() {
  const [privacy, setPrivacy] = useState(readPrivacyMode);
  const [feedAccount, setFeedAccount] = useState("");
  const [feedAuthor, setFeedAuthor] = useState<FeedAuthor | null>(null);
  const [filter, setFilter] = useState<IMFilterType>("all");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [settings, setSettings] = useState<IMSettings>(DEFAULT_SETTINGS);
  const [toasts, setToasts] = useState<HomeToast[]>([]);
  const nextToastId = useRef(0);
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const [rowSettings, setRowSettings] = useState<{ account: string; id: string; button: HTMLButtonElement } | null>(null);
  const [loginPending, setLoginPending] = useState<boolean>(false);
  const [messageJump, setMessageJump] = useState<{ key: ConversationKey; messageId: string } | null>(null);
  const [archivedJump, setArchivedJump] = useState<{ account: string; key: string; id: string } | null>(null);
  const messageJumpRequest = useRef(0);
  const composer = useRef<ComposerActions>(null);
  const replyToMessage = useCallback((message: WeiboMessage) => composer.current?.reply(message), []);
  const addToast = useCallback((toastData: Omit<HomeToast, "id">) => {
    const generatedId = "toast-" + ++nextToastId.current;
    setToasts((previousToasts) => [...previousToasts, { ...toastData, id: generatedId }]);
    setTimeout(() => {
      setToasts((previousToasts) =>
        previousToasts.filter((existingToast) => existingToast.id !== generatedId)
      );
    }, 4000);
  }, []);

  const handleDismissToast = useCallback((toastId: string) => {
    setToasts((previousToasts) =>
      previousToasts.filter((existingToast) => existingToast.id !== toastId)
    );
  }, []);

  const handleOpenSettings = useCallback(() => {
    setSettingsOpen(true);
  }, []);

  const {
    accountId,
    toastSession,
    contacts,
    contactsLoading,
    contactsError,
    contactsErrorCode,
    selectedKey,
    selectedContact,
    activeState,
    upstream,
    selectConversation,
    closeConversation,
    locateMessage,
    locateQuote,
    loadHistory,
    extendHistory,
    acknowledgeVisibleChat,
    markCurrentConversationAsRead,
    readBlockedReason,
    retryActiveConversationMessages,
    retryContacts,
    sendMessage,
    setLike,
    sessionChanged,
    toggleMute,
    saveDesktopReminder,
    bannerFilterSaved,
  } = useImController({
    privacyMode: privacy,
    settings,
    onToast: addToast,
    renewSession: renewWeiboSession,
  }, !feedAccount);

  if (feedAccount && feedAccount !== accountId) setFeedAccount("");
  const feedOpen = !!feedAccount && feedAccount === accountId;
  const feed = useMemo(() => new FeedController(accountId), [accountId]);
  useEffect(() => feed.start(), [feed]);
  const { unread: feedUnread, loaded: feedLoaded, group, posts } = useSyncExternalStore(feed.subscribe, feed.getSnapshot, feed.getSnapshot);
  if (!feedOpen && feedAuthor) setFeedAuthor(null);
  const feedSource = useMemo<FeedSource | undefined>(() => {
    if (!feedOpen) return;
    const candidates = feedAuthors(posts, feedAuthor);
    const current = feedAuthor ? { accountId, authors: [candidates[0]] } : { accountId, group };
    return { current, group, candidates };
  }, [feedOpen, accountId, posts, group, feedAuthor]);
  const handleTogglePrivacy = useCallback(() => {
    savePrivacyMode(!privacy);
    setPrivacy(!privacy);
    setToasts([]);
    setSearchQuery("");
  }, [privacy]);

  const handleToggleGlobalDnd = useCallback(() => {
    const nextDndState = !settings.doNotDisturb;
    addToast({
      title: "全局免打扰设置",
      body: nextDndState
        ? "🔕 全局免打扰已开启，所有普通消息将静音并不再弹窗"
        : "🔔 全局免打扰已关闭，恢复正常系统通知",
    });
    setSettings((previousSettings) => ({
      ...previousSettings,
      doNotDisturb: nextDndState,
    }));
  }, [settings.doNotDisturb, addToast]);

  const handleLogin = useCallback(() => {
    setLoginPending(true);
    void startWeiboLogin()
      .then((outcome) => {
        if (outcome.status === "ok") {
          // Discard old account requests before loading the newly verified session.
          sessionChanged();
          return;
        }
        if (outcome.status === "unsupported") {
          addToast({ title: "登录微博", body: "请在桌面版应用中登录，浏览器无法读取微博登录态。" });
          return;
        }
        if (outcome.status === "failed") {
          addToast({ title: "登录未完成", body: outcome.message });
        }
      })
      .finally(() => {
        setLoginPending(false);
      });
  }, [addToast, sessionChanged]);

  const handleLogout = useCallback(() => {
    void weiboLogout().then((outcome) => {
      if (outcome.status === "failed") {
        addToast({ title: "退出登录失败", body: outcome.message });
        return;
      }
      if (outcome.status === "unsupported") {
        addToast({ title: "退出登录", body: "请在桌面版应用中操作。" });
        return;
      }
      // Clear visible account data now, even if the next request is offline.
      sessionChanged(true);
    });
  }, [addToast, sessionChanged]);

  const currentUser = useAccountProfile(accountId);
  const rowGroup = rowSettings && rowSettings.account === accountId
    ? contacts.find(contact => contact.user.type === 2 && String(contact.user.id) === rowSettings.id) : undefined;
  const openRowSettings = useCallback((id: string, button: HTMLButtonElement) => {
    if (accountId) setRowSettings({ account: accountId, id, button });
  }, [accountId]);
  const paneKey = (accountId || "init") + ":" + (selectedKey || "none");
  const agentConversationKey = toConversationKey(selectedKey);
  const handleExtendHistory = useCallback(() => {
    void extendHistory();
  }, [extendHistory]);
  const handleOpenAgentMessage = useCallback((key: ConversationKey, messageId: string) => {
    setFeedAccount("");
    const request = ++messageJumpRequest.current;
    setMessageJump(null);
    void locateMessage(key, messageId).then(async outcome => {
      if (messageJumpRequest.current !== request || outcome === "superseded") return;
      if (outcome === "found") {
        setMessageJump({ key, messageId });
      } else {
        if (outcome === "unavailable" && accountId) {
          const archived = await backupRequest<{ key: string }[]>(accountId, { action: "threads" }).catch(() => []);
          if (messageJumpRequest.current !== request) return;
          if (archived.some(thread => thread.key === key)) {
            setArchivedJump({ account: accountId, key, id: messageId });
            return;
          }
        }
        addToast({
          title: "定位原消息",
          body: outcome === "loading" ? "聊天记录正在加载，请稍后再点一次。" : "在可用的聊天记录中找不到这条消息。",
        });
      }
    });
  }, [accountId, addToast, locateMessage]);
  const handleSelectRow = useCallback((key: string | null) => {
    setFeedAccount("");
    messageJumpRequest.current++;
    setMessageJump(null);
    if (key === null) closeConversation();
    else if (key !== selectedKey) void selectConversation(key);
  }, [closeConversation, selectedKey, selectConversation]);
  const handleMessageJump = useCallback(() => setMessageJump(null), []);
  const toggleFeed = useCallback(() => {
    if (!accountId) {
      if (!loginPending) handleLogin();
      return;
    }
    messageJumpRequest.current++;
    setMessageJump(null);
    setFeedAccount(current => current ? "" : accountId);
  }, [accountId, handleLogin, loginPending]);

  return (
    <PrivacyMode value={privacy}>
    <div className="flex h-screen w-screen overflow-hidden bg-background font-sans text-secondary-foreground selection:bg-highlight selection:text-highlight-foreground">
      <WorkspacePanels
        key={accountId}
        contacts={contacts}
        feed={feedSource}
        conversationKey={feedOpen ? null : agentConversationKey}
        conversationName={feedOpen ? null : selectedContact?.user.name ?? null}
        onOpenMessage={handleOpenAgentMessage}
        conversations={
          <ConversationList
            contacts={contacts}
            feedActive={feedOpen}
            feedUnread={feedUnread}
            onToggleFeed={toggleFeed}
            selectedKey={feedOpen ? null : selectedKey}
            onSelectKey={handleSelectRow}
            onGroupSettings={openRowSettings}
            filter={filter}
            onFilterChange={setFilter}
            searchQuery={searchQuery}
            onSearchChange={setSearchQuery}
            globalDnd={settings.doNotDisturb}
            onTogglePrivacy={handleTogglePrivacy}
            onToggleGlobalDnd={handleToggleGlobalDnd}
            onOpenSettings={handleOpenSettings}
            currentUser={currentUser}
            contactsLoading={contactsLoading}
            contactsError={contactsError}
            contactsErrorCode={contactsErrorCode}
            onLogin={handleLogin}
            loginPending={loginPending}
            upstream={upstream}
            onRetryContacts={retryContacts}
          />
        }
      >
        {(feedOpen || feedLoaded) && (
          <FeedPane key={"feed:" + accountId} controller={feed} active={feedOpen} onClose={toggleFeed}
            author={feedAuthor ?? undefined} onAuthor={setFeedAuthor}
            onLogin={handleLogin} loginPending={loginPending} />
        )}
        <Activity mode={feedOpen ? "hidden" : "visible"}>
        <MessagePane
          key={paneKey}
          onReply={replyToMessage}
          onLike={selectedKey?.startsWith("group:") ? setLike : undefined}
          locateQuote={locateQuote}
          accountId={accountId}
          contact={selectedContact}
          conversationKey={selectedKey}
          messages={activeState.messages}
          loading={activeState.loading}
          loadingHistory={activeState.loadingHistory}
          hasMoreHistory={activeState.hasMoreHistory}
          nextCursor={activeState.nextCursor}
          error={activeState.error}
          readState={activeState.readState}
          readError={activeState.readError}
          initialUnreadCount={activeState.initialUnreadCount}
          openingLatestId={activeState.openingLatestId}
          searchExtending={activeState.searchExtending}
          searchExtendError={activeState.searchExtendError}
          jumpToMessageId={messageJump?.key === selectedKey ? messageJump.messageId : undefined}
          onMessageJump={handleMessageJump}
          onLoadHistory={loadHistory}
          // `extendHistory` takes an optional target count, so the click event must not be
          // forwarded into it as one.
          onExtendHistory={handleExtendHistory}
          onSaveDesktopReminder={saveDesktopReminder}
          onBannerFilterSaved={bannerFilterSaved}
          onToggleMute={toggleMute}
          onLatestVisible={acknowledgeVisibleChat}
          onMarkRead={markCurrentConversationAsRead}
          readBlockedReason={readBlockedReason}
          onRetryMessages={retryActiveConversationMessages}
          currentUser={currentUser}
        />
        </Activity>
        {accountId && (
          <MessageComposer ref={composer} key={accountId} accountId={accountId} conversationKey={selectedContact && !feedOpen ? selectedKey : null} onSend={sendMessage} />
        )}
      </WorkspacePanels>

      {rowGroup && rowSettings && <GroupSettings key={rowSettings.account + ":" + rowSettings.id}
        accountId={rowSettings.account} id={rowSettings.id} name={privacy ? "群聊 · ****" : rowGroup.user.name}
        fromRow={{ button: rowSettings.button, close: () => setRowSettings(null) }}
        filter={rowGroup.bannerFilter} onFilterSaved={bannerFilterSaved} onSaved={toggleMute}
        reminder={desktopReminderDraft(rowGroup)} onSaveDesktop={saveDesktopReminder} />}

      <SettingsModal
        isOpen={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        settings={settings}
        onUpdateSettings={setSettings}
        accountId={accountId || null}
        contactsErrorCode={contactsErrorCode}
        onLogin={handleLogin}
        onLogout={handleLogout}
        loginPending={loginPending}
      />

      {archivedJump && accountId === archivedJump.account && <HistoryDialog account={accountId}
        initial={archivedJump} close={() => setArchivedJump(null)} />}

      <NotificationToastContainer
        toasts={toasts.filter(toast => toast.toastSession === undefined || toast.toastSession === toastSession)}
        onDismiss={handleDismissToast}
      />
    </div>
    </PrivacyMode>
  );
}
