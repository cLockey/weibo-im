import { getContactConversationKey } from "@/domain/im/conversation";
import { getMessageId } from "@/domain/im/message";
import type { WeiboContact } from "@/types/im";

export interface UnreadPosition {
  latest: string;
  readThrough: string;
  count: number;
  mention: boolean;
  countedPreview: string;
}

export function newerThan(id: string, baseline: string): boolean {
  return /^\d+$/.test(id) && /^\d+$/.test(baseline) && BigInt(id) > BigInt(baseline);
}

function storageKey(accountId: string, key: string) {
  return "weibo-im.unread.v1." + encodeURIComponent(accountId) + "." + key;
}

// Only identifiers, counts and a mention bit survive a restart. Storage may be
// unavailable in an embedded browser; the in-memory snapshot still works then.
export function readPosition(accountId: string, key: string): UnreadPosition | null {
  try {
    const raw = localStorage.getItem(storageKey(accountId, key));
    if (!raw) return null;
    const position: UnreadPosition = JSON.parse(raw);
    if (typeof position.latest !== "string" || !/^\d+$/.test(position.latest) ||
        !Number.isSafeInteger(position.count) || position.count < 0 ||
        typeof position.mention !== "boolean" || typeof position.readThrough !== "string" ||
        typeof position.countedPreview !== "string") return null;
    return position;
  } catch { return null; }
}

export function savePosition(accountId: string, contact: WeiboContact, readThrough: string, countedPreview?: string) {
  const latest = getMessageId(contact.message);
  if (!accountId || !/^\d+$/.test(latest)) return;
  const position: UnreadPosition = {
    latest, readThrough, count: contact.unread_count, mention: !!contact.hasMention,
    countedPreview: countedPreview ?? (contact.unread_count && !contact.message.isSelf ? latest : ""),
  };
  try {
    localStorage.setItem(storageKey(accountId, getContactConversationKey(contact)), JSON.stringify(position));
  } catch { /* Keep the live count even if storage is unavailable. */ }
}
