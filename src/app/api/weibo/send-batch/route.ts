import type { NextRequest } from "next/server";
import { groupMentionPrefix, applyMentionOnce, planSend, runSendPlan, SendValidationError, UnconfirmedSendError, type SendAttachment } from "@/domain/im/send-batch";
import { getMessageSenderName } from "@/domain/im/message";
import { isSupportedImage, MAX_FILE_BYTES, MAX_IMAGE_BYTES, type UploadKind } from "@/domain/im/upload";
import { deliverOutgoing } from "@/server/im/deliver-outgoing";
import { activeMessageRaw } from "@/server/store/messages";
import { InvalidParamsError, UpstreamNetworkError, UpstreamProtocolError, UpstreamTimeoutError, WeiboApiError } from "@/server/weibo/errors";
import { jsonResponse, toErrorResponse } from "@/server/weibo/http";
import { requireLocalOrigin, sessionForAccount } from "@/server/weibo/mutation";
import { normalizeMessage } from "@/server/weibo/normalize";
import { parseConversationKeyParam, parseStringId } from "@/server/weibo/validation";

interface BatchFile {
  kind: UploadKind;
  file: File;
}

function publicItems(items: { index: number; kind: string; status: string; error?: string }[]) {
  return items.map(({ index, kind, status, error }) => ({
    index,
    kind,
    status,
    ...(error ? { error } : {}),
  }));
}

function readFiles(form: FormData): BatchFile[] {
  const files: BatchFile[] = [];
  for (const [name, value] of form.entries()) {
    if (name !== "image" && name !== "file") continue;
    if (typeof value === "string") throw new InvalidParamsError("Expected a file");
    files.push({ kind: name, file: value });
  }
  return files;
}

function attachmentOf(kind: UploadKind, file: File): SendAttachment {
  if (!file.size || !file.name.trim() || /[/\\\u0000-\u001f\u007f]/.test(file.name)) {
    throw new InvalidParamsError("A named, non-empty image or file is required");
  }
  if (file.size > (kind === "image" ? MAX_IMAGE_BYTES : MAX_FILE_BYTES)) {
    throw new WeiboApiError("The attachment exceeds the upload limit", 413, "FILE_TOO_LARGE");
  }
  if (kind === "image" && !isSupportedImage(file)) throw new InvalidParamsError("Unsupported image format");
  return { kind, name: file.name, size: file.size, type: file.type };
}

function mentionFor(accountId: string, conversationKey: string, replyTo: string | undefined, verbatim: boolean): string {
  if (verbatim || !replyTo || !conversationKey.startsWith("group:")) return "";
  const session = sessionForAccount(accountId);
  const raw = activeMessageRaw(session.accountId, conversationKey, replyTo);
  if (!raw) return "";
  const source = normalizeMessage(JSON.parse(raw), session.ownUserId);
  return groupMentionPrefix({
    conversationKey,
    isSelf: source.isSelf === true,
    senderName: getMessageSenderName(source),
  });
}

function stopError(error: unknown): Error {
  if (
    error instanceof UpstreamProtocolError ||
    error instanceof UpstreamTimeoutError ||
    error instanceof UpstreamNetworkError
  ) {
    return new UnconfirmedSendError(error.message);
  }
  return error instanceof Error ? error : new Error("发送失败");
}

export async function POST(request: NextRequest) {
  try {
    requireLocalOrigin(request);
    const type = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    let accountId: unknown;
    let conversationKey: unknown;
    let text = "";
    let replyTo: string | undefined;
    let verbatim = false;
    let files: BatchFile[] = [];
    if (type === "application/json") {
      const body: unknown = await request.json().catch(() => null);
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new InvalidParamsError("Expected a send object");
      const record = body as Record<string, unknown>;
      accountId = record.accountId;
      conversationKey = record.conversationKey;
      if (record.text !== undefined && typeof record.text !== "string") throw new InvalidParamsError("text must be a string");
      text = typeof record.text === "string" ? record.text : "";
      replyTo = record.replyTo === undefined ? undefined : parseStringId(record.replyTo, "replyTo");
      verbatim = record.verbatim === true;
    } else if (type === "multipart/form-data") {
      if (Number(request.headers.get("content-length")) > MAX_FILE_BYTES * 8 + 1024 * 1024) {
        throw new WeiboApiError("The file exceeds 100 MB", 413, "FILE_TOO_LARGE");
      }
      const form = await request.formData().catch(() => { throw new InvalidParamsError("Invalid multipart upload"); });
      accountId = form.get("accountId");
      conversationKey = form.get("conversationKey");
      const rawText = form.get("text");
      if (typeof rawText === "string") text = rawText;
      const rawReply = form.get("replyTo");
      replyTo = rawReply === null ? undefined : parseStringId(rawReply, "replyTo");
      verbatim = form.get("verbatim") === "1";
      files = readFiles(form);
    } else {
      throw new InvalidParamsError("Expected JSON or a multipart upload");
    }

    const target = parseConversationKeyParam(conversationKey);
    if (!target) throw new InvalidParamsError("A conversation is required");
    const session = sessionForAccount(accountId);
    const mentionPrefix = mentionFor(session.accountId, target, replyTo, verbatim);
    const outgoingText = applyMentionOnce(text, mentionPrefix, verbatim);
    let plan;
    try {
      plan = planSend({
        conversationKey: target,
        text: outgoingText,
        replyTo,
        mentionPrefix,
        attachments: files.map((entry) => attachmentOf(entry.kind, entry.file)),
      });
    } catch (error) {
      if (error instanceof SendValidationError) throw new InvalidParamsError(error.message);
      throw error;
    }

    const report = await runSendPlan(plan, async (item) => {
      try {
        if (item.kind === "text") {
          await deliverOutgoing({
            accountId: session.accountId,
            conversationKey: target,
            text: item.text,
            replyTo: item.replyTo,
          });
          return;
        }
        const entry = files[item.attachmentIndex];
        if (!entry) throw new InvalidParamsError("Missing attachment");
        await deliverOutgoing({
          accountId: session.accountId,
          conversationKey: target,
          text: item.text,
          upload: entry,
        });
      } catch (error) {
        throw stopError(error);
      }
    });

    return jsonResponse({
      ok: report.ok,
      accountId: session.accountId,
      conversationKey: target,
      items: publicItems(report.items),
    });
  } catch (error: unknown) {
    return toErrorResponse(error);
  }
}
