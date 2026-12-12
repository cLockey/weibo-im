import type { MessageQuote, WeiboMessage } from "@/types/im";
import { getConversationPreview } from "./conversation";
import { getMessageId, getMessageSenderName } from "./message";

export const groupReplyDivider = "」\n- - - - - - - - - - - - - - -\n";

export function quoteMessage(message: WeiboMessage): MessageQuote {
  const text = getConversationPreview(message) || (message.media_type === 1 ? "[图片]" : "[消息]");
  return { id: getMessageId(message), sender: getMessageSenderName(message), text };
}

function replyBoundary(content: string) {
  if (!content.startsWith("「")) return -1;
  const end = content.lastIndexOf(groupReplyDivider);
  return end > 1 ? end : -1;
}

/** A reply can itself be quoted as either its full wire text or just its own words. */
export function ownMessageText(content: string) {
  const end = replyBoundary(content);
  return end < 0 ? content : content.slice(end + groupReplyDivider.length);
}

export function splitGroupReply(content: string): { quote: MessageQuote; bodies: string[]; reply: string } | undefined {
  const end = replyBoundary(content);
  if (end < 0 || end + groupReplyDivider.length === content.length) return;
  const excerpt = content.slice(1, end);
  const author = /^@([^@:\s：]{1,64})[:：]/u.exec(excerpt);
  const literal = excerpt.slice(author?.[0].length ?? 0);
  // One space after the label may be formatting or part of the original.
  // Check both spellings together so a collision cannot select either one.
  const bodies = author && literal.startsWith(" ") ? [literal.slice(1), literal] : [literal];
  return {
    bodies,
    quote: { sender: author?.[1] ?? "", text: ownMessageText(bodies[0]) },
    reply: content.slice(end + groupReplyDivider.length),
  };
}
