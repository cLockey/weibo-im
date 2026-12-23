import { getContactConversationKey } from "@/domain/im/conversation";
import { messageAttachment, type Attachment } from "@/domain/im/attachment";
import {
  getMessageId,
  getMessageSenderId,
  getMessageSenderName,
  getMessageTimestamp,
  isMessageRecalled,
  resolveImageUrl,
  resolveMessageImage,
  weiboFileUrl,
} from "@/domain/im/message";
import type { WeiboContact, WeiboMessage } from "@/types/im";
import { toIsoTimestamp } from "./format";

/**
 * The CLI publishes a flat projection instead of the raw upstream records: the raw shape
 * carries avatar URLs, protocol flags and nested duplicates that an agent has to guess at.
 * Field names here are the CLI's own contract.
 */
export interface CliMessage {
  id: string;
  time: number;
  timeIso: string | null;
  sender: string;
  senderId: string | null;
  isSelf: boolean;
  text: string;
  recalled: boolean;
  imageUrl: string | null;
  fileUrl?: string;
  type?: "file";
  attachment?: Attachment;
}

export interface CliContact {
  key: string;
  kind: "group" | "dm";
  id: string;
  name: string;
  unread: number;
  muted: boolean;
  mention: boolean;
  pinned: boolean;
  lastMessage: CliMessage | null;
}

export function projectMessage(message: WeiboMessage): CliMessage {
  const timestamp = getMessageTimestamp(message);
  const image = resolveMessageImage(message);
  const url = image?.kind === "url" ? image.url : resolveImageUrl(message);
  const file = message.media_type === 5;
  const attachment = messageAttachment(message);
  const recalled = isMessageRecalled(message);
  return {
    id: getMessageId(message),
    time: timestamp,
    timeIso: toIsoTimestamp(timestamp),
    sender: getMessageSenderName(message),
    senderId: getMessageSenderId(message),
    isSelf: Boolean(message.isSelf),
    text: message.text ?? message.content ?? "",
    recalled,
    imageUrl: file ? null : url ?? null,
    ...(attachment ? { type: "file" as const, attachment } : {}),
    ...(attachment ? { fileUrl: weiboFileUrl(attachment.fid) } : {}),
  };
}

export function projectContact(contact: WeiboContact): CliContact {
  const isGroup = contact.user.type === 2;
  const lastMessage = contact.message ? projectMessage(contact.message) : null;
  return {
    key: getContactConversationKey(contact),
    kind: isGroup ? "group" : "dm",
    id: String(contact.user.id),
    name: contact.user.name || contact.user.screen_name || "",
    unread: contact.unread_count || 0,
    muted: contact.isMuted ?? contact.user.remindSetting === 1,
    mention: Boolean(contact.hasMention),
    pinned: Boolean(contact.is_top),
    lastMessage: lastMessage !== null && lastMessage.id.length > 0 ? lastMessage : null,
  };
}
