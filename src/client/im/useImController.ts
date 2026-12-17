import { useCallback, useState, useEffect, useLayoutEffect, useSyncExternalStore } from "react";
import { getContactConversationKey } from "@/domain/im/conversation";
import { ImController, EMPTY_VIEW, ControllerOptions, type ImSnapshot, waitingForReadBody } from "@/client/im/controller";

export type { ConversationViewState } from "@/client/im/controller";

function readBlockedReason({ readVerification, upstream, contactsError }: ImSnapshot) {
  if (readVerification === "checking") return "正在核对当前账号，暂时无法标为已读。";
  if (upstream.sessionExpired) return "登录已失效，请在会话列表重新登录后再标为已读。";
  if (readVerification !== "failed") return null;
  return contactsError
    ? "账号核对失败，暂时无法标为已读。请在会话列表点击「重试」，或等待自动刷新。"
    : "账号核对失败，暂时无法标为已读。请检查网络并等待自动刷新。";
}

export function useImController(options: ControllerOptions, chatVisible = true) {
  const [controller] = useState(() => new ImController(options));
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);

  useLayoutEffect(() => { controller.configure(options); }, [controller, options]);

  useEffect(() => {
    controller.start();
    return controller.stop;
  }, [controller]);

  const selectedContact = snapshot.contacts.find(contact => getContactConversationKey(contact) === snapshot.selectedKey) || null;
  const activeState = (snapshot.selectedKey && snapshot.conversations[snapshot.selectedKey]) || EMPTY_VIEW;
  // Only acknowledge the snapshot whose latest body the pane actually measured.
  // A verification refresh must re-arm that measurement even if the list is unchanged.
  const acknowledgeVisibleChat = useCallback(() => {
    if (!chatVisible || document.visibilityState !== "visible" || !document.hasFocus() ||
        controller.getSnapshot() !== snapshot) return;
    void controller.acknowledge();
  }, [chatVisible, controller, snapshot]);

  const markCurrentConversationAsRead = useCallback(() => {
    if (!chatVisible || controller.getSnapshot() !== snapshot) return;
    void controller.markCurrentConversationAsRead();
  }, [chatVisible, controller, snapshot]);

  return {
    ...snapshot,
    selectedContact,
    activeState,
    acknowledgeVisibleChat,
    selectConversation: controller.selectConversation,
    closeConversation: controller.closeConversation,
    locateMessage: controller.locateMessage,
    locateQuote: controller.locateQuote,
    sendMessage: controller.sendMessage,
    setLike: controller.setLike,
    loadHistory: controller.loadHistory,
    extendHistory: controller.extendHistory,
    markCurrentConversationAsRead,
    readBlockedReason: readBlockedReason(snapshot) || (waitingForReadBody(activeState)
      ? "未读消息尚未加载，暂时无法标为已读。请等待自动刷新或重新打开会话。" : null),
    retryActiveConversationMessages: controller.loadConversation,
    retryContacts: controller.refreshContacts,
    sessionChanged: controller.sessionChanged,
    saveDesktopReminder: controller.saveDesktopReminder,
    bannerFilterSaved: controller.bannerFilterSaved,
    toggleMute: controller.toggleMute,
  };
}
