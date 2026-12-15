import { useState, useEffect, useEffectEvent, useLayoutEffect, useSyncExternalStore } from "react";
import { getContactConversationKey } from "@/domain/im/conversation";
import { ImController, EMPTY_VIEW, ControllerOptions } from "@/client/im/controller";

export type { ConversationViewState } from "@/client/im/controller";

export function useImController(options: ControllerOptions, chatVisible = true) {
  const [controller] = useState(() => new ImController(options));
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);

  useLayoutEffect(() => { controller.configure(options); }, [controller, options]);

  const acknowledgeVisibleChat = useEffectEvent(() => {
    if (chatVisible) void controller.acknowledge();
  });

  useEffect(() => {
    controller.start();
    const onVisible = () => acknowledgeVisibleChat();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      controller.stop();
    };
  }, [controller]);

  useEffect(() => { acknowledgeVisibleChat(); }, [chatVisible, snapshot]);

  return {
    ...snapshot,
    selectedContact: snapshot.contacts.find(contact => getContactConversationKey(contact) === snapshot.selectedKey) || null,
    activeState: (snapshot.selectedKey && snapshot.conversations[snapshot.selectedKey]) || EMPTY_VIEW,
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
