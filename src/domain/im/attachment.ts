import type { WeiboMessage } from "@/types/im";
import { attachmentIds } from "./message";
import { classifyMessage } from "./message-kind";

export interface Attachment {
  fid: string;
  filename: string | null;
  size: number | null;
  mimeType: string | null;
}

const types: Record<string, string> = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  zip: "application/zip",
  rar: "application/vnd.rar",
  "7z": "application/x-7z-compressed",
  csv: "text/csv",
  txt: "text/plain",
  md: "text/markdown",
};

export function attachmentMime(filename: string | null, mime?: unknown) {
  const normalized = typeof mime === "string" ? mime.split(";")[0].trim().toLowerCase() : "";
  if (normalized !== "application/octet-stream" && /^[\w.+-]+\/[\w.+-]+$/.test(normalized)) return normalized;
  const extension = filename?.match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase();
  if (extension && Object.hasOwn(types, extension)) return types[extension];
  return normalized === "application/octet-stream" ? normalized : null;
}

export function attachmentName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.replace(/[\\/:*?"<>|\p{Cc}\p{Cf}]/gu, "_").trim().replace(/[. ]+$/, "");
  if (!name || /^(?:con|conin\$|conout\$|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(name)) return null;
  // Leave space for collision suffixes on filesystems with a 255-byte name limit.
  if (new TextEncoder().encode(name).length <= 230) return name;
  const suffix = name.match(/\.[\w-]{1,16}$/)?.[0] ?? "";
  return Array.from(name).slice(0, 52).join("") + suffix;
}

export function isAttachmentId(value: unknown): value is string {
  return typeof value === "string" && /^[1-9]\d{0,31}$/.test(value);
}

/** Older normalized messages sometimes kept the msget URL as their only file reference. */
function legacyFid(value: string | undefined) {
  if (typeof value !== "string" || !URL.canParse(value)) return;
  const url = new URL(value);
  if (url.username || url.password || !["https://upload.api.weibo.com", "https://api.weibo.com"].includes(url.origin) ||
      url.pathname !== "/2/mss/msget" || url.searchParams.getAll("fid").length !== 1) return;
  return url.searchParams.get("fid");
}

export function messageAttachment(message: WeiboMessage): Attachment | undefined {
  if (message.media_type !== 5 || message.isRecalled || (message.kind ?? classifyMessage(message)) !== "chat") return;
  const ids = attachmentIds(message);
  if (ids != null && (!Array.isArray(ids) || ids.length > 1)) return;
  const raw = ids?.length ? ids[0] : legacyFid(message.imageUrl);
  if (typeof raw !== "string" && !Number.isSafeInteger(raw)) return;
  const fid = String(raw);
  if (!isAttachmentId(fid)) return;
  const body = (message.text || message.content || "").trim();
  const filename = attachmentName(message.filename) ?? (/\.[\w-]{1,16}$/.test(body) ? attachmentName(body) : null);
  const size = message.fileSize;
  return {
    fid, filename,
    size: typeof size === "number" && Number.isSafeInteger(size) && size >= 0 ? size : null,
    mimeType: attachmentMime(filename, message.mimeType),
  };
}
