import type { NextRequest } from "next/server";
import { isAttachmentId } from "@/domain/im/attachment";
import { localAttachmentAction, saveLocalAttachment } from "@/server/attachments/local";
import { remoteAttachment } from "@/server/attachments/remote";
import { InvalidParamsError, SessionMissingError } from "@/server/weibo/errors";
import { jsonResponse, toErrorResponse } from "@/server/weibo/http";
import { requireLocalOrigin, sessionForAccount } from "@/server/weibo/mutation";
import { getServerSession } from "@/server/weibo/session";
import { parseConversationKeyParam } from "@/server/weibo/validation";

export const dynamic = "force-dynamic";

export async function POST(request: NextRequest) {
  try {
    requireLocalOrigin(request);
    if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") {
      throw new InvalidParamsError("Expected JSON");
    }
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new InvalidParamsError("Invalid body");
    const { action, id, fid, accountId, messageId } = body;
    const session = accountId === undefined ? getServerSession() : sessionForAccount(accountId);
    if (!session) throw new SessionMissingError();
    const guard = () => { sessionForAccount(session.accountId); };

    if (action === "inspect" || action === "download" || action === "export") {
      if (!isAttachmentId(fid)) throw new InvalidParamsError("Invalid attachment ID");
      const key = parseConversationKeyParam(body.key);
      if ((key || messageId !== undefined) && (!key || !isAttachmentId(messageId))) {
        throw new InvalidParamsError("Expected both a conversation key and a message ID");
      }
      const { attachment, file } = await remoteAttachment(session, fid, action === "inspect", guard,
        key ? { key, messageId } : undefined);
      guard();
      const result = { ok: true, accountId: session.accountId, attachment };
      if (!file) return jsonResponse(result);
      if (action === "export") {
        // The caller chooses a directory on its own machine. Never accept a path from HTTP.
        return new Response(new Uint8Array(file.bytes), {
          headers: {
            "Cache-Control": "private, no-store",
            "Content-Type": "application/octet-stream",
            "Content-Disposition": "attachment",
            "X-Content-Type-Options": "nosniff",
            "X-Weibo-Attachment": encodeURIComponent(JSON.stringify({ ...attachment, filename: file.filename })),
          },
        });
      }
      const saved = await saveLocalAttachment(session.accountId, file, guard);
      guard();
      return jsonResponse({ ...result, ...saved });
    }

    if (action !== "info" && action !== "saveAs" && action !== "open" && action !== "preview" && action !== "reveal") {
      throw new InvalidParamsError("Invalid attachment action");
    }
    if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)) throw new InvalidParamsError("Invalid local ID");
    const result = await localAttachmentAction(session.accountId, id, action, guard);
    guard();
    return jsonResponse({ ok: true, ...result });
  } catch (error) {
    return toErrorResponse(error);
  }
}
