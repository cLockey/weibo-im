import { attachmentMime, attachmentName, messageAttachment, type Attachment } from "@/domain/im/attachment";
import { weiboFileUrl } from "@/domain/im/message";
import { downloadFile, inspectFile, type DownloadedFile, type FileMetadata } from "@/server/file-download/service";
import { storedPayload } from "@/server/im/history";
import { getDatabase } from "@/server/store";
import { activeMessageRaw } from "@/server/store/messages";
import { WeiboApiError } from "@/server/weibo/errors";
import { normalizeMessage } from "@/server/weibo/normalize";
import type { ServerSession } from "@/server/weibo/session";

type Location = { key: string; messageId: string };

function fromMessage(json: string, id: string, fid: string) {
  const raw = storedPayload(json, id);
  if (raw?.media_type !== 5) return;
  try {
    const attachment = messageAttachment(normalizeMessage(raw));
    if (attachment?.fid === fid) return attachment;
  } catch {
    // Malformed legacy messages cannot authorize a transfer.
  }
}

function forbidden(): never {
  throw new WeiboApiError("当前账号没有可用的文件消息，请先用 files 读取对应会话", 403, "FILE_FORBIDDEN");
}

/** A substring narrows legacy rows only. Authorization always checks the typed top-level file. */
function resolveSource(accountId: string, fid: string, location?: Location) {
  if (location) {
    const json = activeMessageRaw(accountId, location.key, location.messageId);
    const attachment = json && fromMessage(json, location.messageId, fid);
    return attachment ? { attachment, location } : forbidden();
  }
  const query = getDatabase().prepare(
    "select conversation_key, message_id, raw_json from messages where account_id=? and is_recalled=0 and instr(raw_json, ?) > 0"
  );
  for (const row of query.iterate(accountId, fid)) {
    const messageId = String(row.message_id);
    const attachment = fromMessage(String(row.raw_json), messageId, fid);
    if (attachment) return { attachment, location: { key: String(row.conversation_key), messageId } };
  }
  forbidden();
}

function metadata(source: Attachment, upstream: FileMetadata | DownloadedFile): Attachment {
  const fallback = "weibo-file-" + source.fid;
  const filename = upstream.filename === fallback ? source.filename : attachmentName(upstream.filename) ?? source.filename;
  const size = "bytes" in upstream ? upstream.bytes.byteLength : upstream.byteLength ?? source.size;
  const mimeType = attachmentMime(filename, upstream.contentType === "application/octet-stream"
    ? source.mimeType ?? upstream.contentType : upstream.contentType);
  return { fid: source.fid, filename, size, mimeType };
}

export async function remoteAttachment(
  session: ServerSession, fid: string, inspect: boolean, guard: () => void, location?: Location,
) {
  const source = resolveSource(session.accountId, fid, location);
  const url = weiboFileUrl(fid);
  const upstream = await (inspect ? inspectFile : downloadFile)(url, session.cookie);
  guard();
  resolveSource(session.accountId, fid, source.location);
  const attachment = metadata(source.attachment, upstream);
  const file = "bytes" in upstream ? {
    bytes: upstream.bytes,
    filename: attachment.filename ?? "weibo-file-" + fid,
    contentType: attachment.mimeType ?? "application/octet-stream",
  } : null;
  return { attachment, file };
}
