import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  isImageAttachment,
  parseMessageContent,
  type MessageContentSegment,
} from "@/domain/im/message-content";
import { originalImageSource, parsePictureInfos } from "@/domain/im/message-image";
import { resolveMessageImage, weiboFileUrl } from "@/domain/im/message";
import {
  downloadDirectoriesForLookup,
  downloadFile,
} from "@/server/file-download/service";
import { proxyMessageImage } from "@/server/image-proxy/message-image";
import { localPublicImage } from "@/server/image-proxy/service";
import type { ServerSession } from "@/server/weibo/session";
import { limits, type Attachment, type ChatRecord } from "./protocol";

export const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export function mediaSegments(record: ChatRecord) {
  const body = record.original ?? record.message;
  const message =
    record.image && isImageAttachment(body) ? { ...body, imageUrl: body.imageUrl ?? record.image } : body;
  const media = parseMessageContent(message).filter(
    (segment): segment is Media =>
      segment.kind !== "text" && (segment.kind !== "link-card" || !!segment.imageUrl),
  );
  // The live bubble displays a single gallery item. Archive remaining protocol attachments
  // after the live segment slots so a move does not discard a multi-file message.
  const pictures = parsePictureInfos(body.pic_infos);
  for (const pic of pictures?.slice(1) ?? []) {
    const source = resolveMessageImage({ pic_infos: [pic] });
    if (source) media.push({ kind: "image", source });
  }
  if (!pictures?.length) {
    for (const fid of body.fids?.slice(1) ?? []) {
      if (body.media_type === 5) media.push({ kind: "file", url: weiboFileUrl(fid), label: "文件" });
      else if (body.media_type === 10) media.push({ kind: "video", fid });
      else if (body.media_type === 1) {
        const source = resolveMessageImage({ media_type: 1, fids: [fid] });
        if (source) media.push({ kind: "image", source });
      }
    }
  }
  const pictureIds = new Map<string, string>();
  for (const picture of pictures ?? []) {
    if (!picture.pid) continue;
    for (const url of [picture.original_pic, picture.bmiddle_pic, picture.thumbnail_pic])
      if (url) pictureIds.set(url, picture.pid);
  }
  return media.map((segment) =>
    segment.kind === "image" && segment.source.kind === "url"
      ? { ...segment, pictureId: pictureIds.get(segment.source.url) }
      : segment,
  );
}
type Media = Exclude<MessageContentSegment, { kind: "text" }> & { pictureId?: string };
type Bytes = { bytes: Uint8Array; name: string; mime: string; quality: "original" | "thumbnail" };

async function localFileAt(name: string, expectedSize: number | undefined, directory: string) {
  if (!name || name !== path.basename(name) || /[/\\:\x00]/.test(name) || name === "..") return;
  let file;
  try {
    const filename = path.join(/* turbopackIgnore: true */ directory, name);
    const expected = await lstat(filename, { bigint: true });
    if (!expected.isFile()) return;
    file = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = await file.stat({ bigint: true });
    if (
      !stat.isFile() ||
      stat.size <= 0 ||
      stat.size > limits.resource ||
      stat.dev !== expected.dev ||
      stat.ino !== expected.ino ||
      (expectedSize !== undefined && Number(stat.size) !== expectedSize)
    )
      return;
    const bytes = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < bytes.length) {
      const read = await file.read(bytes, offset, bytes.length - offset);
      if (!read.bytesRead) return;
      offset += read.bytesRead;
    }
    return bytes;
  } catch {
    return;
  } finally {
    await file?.close();
  }
}

async function localFile(name: string, expectedSize?: number, directories = downloadDirectoriesForLookup()) {
  for (const directory of directories) {
    const bytes = await localFileAt(name, expectedSize, directory);
    if (bytes) return bytes;
  }
}

export async function readMedia(
  db: DatabaseSync,
  session: ServerSession,
  thread: string,
  record: ChatRecord,
  slot: number,
  media: Media,
  fill: boolean,
): Promise<Bytes | undefined> {
  const saved = db
    .prepare(
      `select a.quality, a.name, a.mime, b.bytes from backup_attachments a join backup_blobs b
    on a.account_id=b.account_id and a.digest=b.digest where a.account_id=? and a.conversation_key=? and a.message_id=? and a.slot=?`,
    )
    .get(session.accountId, thread, record.id, slot);
  const previous = saved && {
    quality: saved.quality as Bytes["quality"],
    name: String(saved.name),
    mime: String(saved.mime),
    bytes: saved.bytes as Uint8Array,
  };
  if (previous?.quality === "original") return previous;

  if (media.kind === "image" || media.kind === "link-card") {
    const source =
      media.kind === "image"
        ? originalImageSource(media.source)
        : { kind: "url" as const, url: media.imageUrl! };
    const identity = source.kind === "pid" ? source.pid : source.url;
    const tracked = db
      .prepare("select filename,mime,digest from backup_saved_images where account_id=? and source=?")
      .get(session.accountId, identity);
    const onlyPreview =
      media.kind === "link-card" ||
      (source.kind === "url" &&
        parsePictureInfos((record.original ?? record.message).pic_infos)?.some(
          (pic) => !pic.original_pic && [pic.bmiddle_pic, pic.thumbnail_pic].includes(source.url),
        ));
    const quality = onlyPreview ? "thumbnail" : "original";
    const cached = source.kind === "url" && localPublicImage(source.url);
    if (cached)
      return {
        bytes: cached.bytes,
        mime: cached.contentType,
        quality,
        name: "image." + cached.contentType.split("/")[1],
      };
    if (tracked) {
      const bytes = await localFile(String(tracked.filename));
      if (bytes && hash(bytes) === tracked.digest)
        return { bytes, quality, name: String(tracked.filename), mime: String(tracked.mime) };
    }
    if (fill) {
      const fetchImage = async (target: typeof source, tier: Bytes["quality"]): Promise<Bytes> => {
        const response = await proxyMessageImage(target, session.accountId);
        const mime = response.headers.get("content-type")?.split(";")[0] || "image/jpeg";
        return {
          bytes: new Uint8Array(await response.arrayBuffer()),
          mime,
          name: "image." + mime.split("/")[1],
          quality: tier,
        };
      };
      try {
        return await fetchImage(source, quality);
      } catch {
        if (media.kind === "image" && media.source.kind === "url" && media.source.previewUrl) {
          try {
            return await fetchImage({ kind: "url", url: media.source.previewUrl }, "thumbnail");
          } catch {
            /* Missing. */
          }
        }
      }
    }
    if (media.kind === "image" && media.source.kind === "url" && media.source.previewUrl) {
      const thumbnail = localPublicImage(media.source.previewUrl);
      if (thumbnail)
        return {
          bytes: thumbnail.bytes,
          mime: thumbnail.contentType,
          quality: "thumbnail",
          name: "preview." + thumbnail.contentType.split("/")[1],
        };
    }
    return previous;
  }
  const url = media.kind === "file" ? media.url : weiboFileUrl(media.fid);
  const existing = db
    .prepare(
      `select filename, local_path, byte_length, content_type from downloaded_files
       join backup_download_owners using(message_id, attachment_url)
       where message_id=? and attachment_url=? and account_id=?`,
    )
    .get(record.id, url, session.accountId);
  const existingFilename = String(existing?.filename ?? "");
  const existingPath = String(existing?.local_path ?? "");
  const existingDirectory = existing && downloadDirectoriesForLookup().find((directory) =>
    path.resolve(existingPath) === path.join(path.resolve(directory), existingFilename));
  if (existing && existingDirectory) {
    const bytes = await localFile(existingFilename, Number(existing.byte_length), [existingDirectory]);
    if (bytes)
      return {
        bytes,
        mime: String(existing.content_type),
        name: String(existing.filename),
        quality: "original",
      };
  }
  if (fill) {
    try {
      const file = await downloadFile(url, session.cookie);
      return { bytes: file.bytes, mime: file.contentType, name: file.filename, quality: "original" };
    } catch {
      /* Keep the message even when its file can no longer be acquired. */
    }
  }
  if (media.kind === "video" && media.posterUrl) {
    const poster = await readMedia(
      db,
      session,
      thread,
      record,
      slot,
      { kind: "image", source: { kind: "url", url: media.posterUrl } },
      fill,
    );
    if (poster) return { ...poster, quality: "thumbnail" };
  }
  return previous;
}

export function missingAttachment(slot: number): Attachment {
  return { slot, quality: "missing", name: "", mime: "", path: null };
}
