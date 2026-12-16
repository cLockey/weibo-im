import { useCallback, useState, useEffect, useLayoutEffect, useSyncExternalStore } from "react";
import { getContactConversationKey } from "@/domain/im/conversation";
import { ImController, EMPTY_VIEW, ControllerOptions } from "@/client/im/controller";

export type { ConversationViewState } from "@/client/im/controller";

export function useImController(options: ControllerOptions, chatVisible = true) {
  const [controller] = useState(() => new ImController(options));
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);

  useLayoutEffect(() => { controller.configure(options); }, [controller, options]);

  useEffect(() => {
    controller.start();
    return () => controller.stop();
  }, [controller]);

  const selectedContact = snapshot.contacts.find(contact => getContactConversationKey(contact) === snapshot.selectedKey) || null;
  const activeState = (snapshot.selectedKey && snapshot.conversations[snapshot.selectedKey]) || EMPTY_VIEW;
  // A scroll or focus event can race the next render. Only acknowledge the exact
  // conversation and message window whose bottom the pane actually measured.
  const acknowledgeVisibleChat = useCallback(() => {
    if (!chatVisible || !selectedContact || document.visibilityState !== "visible" || !document.hasFocus()) return;
    const current = controller.getSnapshot();
    const key = current.selectedKey;
    if (!key || current.accountId !== snapshot.accountId || key !== snapshot.selectedKey ||
        current.conversations[key] !== activeState || !current.contacts.includes(selectedContact)) return;
    void controller.acknowledge();
  }, [chatVisible, controller, snapshot.accountId, snapshot.selectedKey, activeState, selectedContact]);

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
    markCurrentConversationAsRead: controller.markCurrentConversationAsRead,
    retryActiveConversationMessages: controller.loadConversation,
    retryContacts: controller.refreshContacts,
    sessionChanged: controller.sessionChanged,
    saveDesktopReminder: controller.saveDesktopReminder,
    bannerFilterSaved: controller.bannerFilterSaved,
    toggleMute: controller.toggleMute,
  };
}
