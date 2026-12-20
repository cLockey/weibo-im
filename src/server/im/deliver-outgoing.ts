import { normalizeMessage } from "@/server/weibo/normalize";
import { activeMessageRaw } from "@/server/store/messages";
import type { UploadKind } from "@/domain/im/upload";
import { invalidateAfterSend, saveOutgoingQuote } from "@/server/im/read-through";
import { InvalidParamsError } from "@/server/weibo/errors";
import { sendMessage } from "@/server/weibo/service";
import { sessionForAccount } from "@/server/weibo/mutation";
import { uploadAttachment } from "@/server/weibo/upload";
import type { ConversationKey } from "@/types/api";

export interface OutgoingDelivery {
  accountId: string;
  conversationKey: ConversationKey;
  text: string;
  replyTo?: string;
  upload?: { kind: UploadKind; file: File };
}

/**
 * One already-validated item. Reused by the single-message route and the shared batch.
 * A returned id is an upstream receipt; a missing quote relation is recorded separately.
 */
export async function deliverOutgoing(input: OutgoingDelivery): Promise<{ quoteRelationStored?: boolean }> {
  const session = sessionForAccount(input.accountId);
  let quoteRelationStored: boolean | undefined;
  if (input.upload) {
    const fid = await uploadAttachment(session.cookie, input.conversationKey, input.upload.kind, input.upload.file);
    const activeSession = sessionForAccount(input.accountId);
    await sendMessage(activeSession.cookie, input.conversationKey, input.text, {
      fid,
      mediaType: input.upload.kind === "image" ? 1 : 5,
    });
  } else if (input.replyTo) {
    const raw = activeMessageRaw(session.accountId, input.conversationKey, input.replyTo);
    if (!raw) throw new InvalidParamsError("原消息已撤回或不在当前会话");
    const source = normalizeMessage(JSON.parse(raw), session.ownUserId);
    if (source.kind !== "chat") throw new InvalidParamsError("这条消息不支持引用");
    const replyId = await sendMessage(
      session.cookie,
      input.conversationKey,
      input.text,
      undefined,
      input.replyTo,
      session.ownUserId,
    );
    quoteRelationStored = !!replyId && saveOutgoingQuote(session, input.conversationKey, replyId, input.replyTo);
  } else {
    await sendMessage(session.cookie, input.conversationKey, input.text);
  }
  await invalidateAfterSend(session.accountId, input.conversationKey);
  return { quoteRelationStored };
}
