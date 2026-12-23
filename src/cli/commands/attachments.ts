import path from "node:path";
import { attachmentName, isAttachmentId, type Attachment } from "@/domain/im/attachment";
import { saveDownloadedFile } from "@/server/file-download/service";
import type { MessagesResponse } from "@/types/api";
import { expectNoExtraPositionals, parseCommandArgs, parseConversationKeyArgument, parseCursorOption,
  parseIntegerOption, requireStringOption, type ParsedCommandArgs } from "../args";
import { connectToDesktop, type ApiClient } from "../client";
import { shouldRenderJson, writeJson, writeWarning, type CliContext } from "../context";
import { EXIT_SUCCESS, RequestFailedError, UsageError } from "../errors";
import { formatUtcTimestamp, renderTable, toSingleLine } from "../format";
import { DOWNLOAD_HELP, DOWNLOAD_USAGE, FILES_HELP, FILES_USAGE } from "../help";
import { projectMessage, type CliMessage } from "../project";
import { mergeWorstUpstream, normalizeUpstream, reportUpstream } from "../upstream";

function accountOption(args: ParsedCommandArgs, usage: string) {
  const account = requireStringOption(args.values, "account");
  if (account !== undefined && !/^uid:[1-9]\d{0,31}$/.test(account)) throw new UsageError("Invalid --account", usage);
  return account;
}

function malformed(): never {
  throw new RequestFailedError("Invalid attachment response from the desktop app");
}

function readJson(value: string) {
  try {
    return JSON.parse(value);
  } catch {
    malformed();
  }
}

export async function runDownload(context: CliContext, argv: string[]) {
  const args = parseCommandArgs(argv, { out: { type: "string" }, account: { type: "string" } }, DOWNLOAD_USAGE);
  if (args.helpRequested) {
    context.stdout(DOWNLOAD_HELP);
    return EXIT_SUCCESS;
  }
  expectNoExtraPositionals(args.positionals, 1, DOWNLOAD_USAGE);
  const fid = args.positionals[0];
  const directory = requireStringOption(args.values, "out");
  const accountId = accountOption(args, DOWNLOAD_USAGE);
  if (!isAttachmentId(fid)) throw new UsageError("A numeric file fid is required", DOWNLOAD_USAGE);
  if (directory !== undefined && !directory.trim()) throw new UsageError("An output directory is required", DOWNLOAD_USAGE);

  const { client } = await connectToDesktop(context, args.global.server);
  const response = await client.attachment({ action: directory ? "export" : "download", fid, accountId });
  let out: string;
  let filename: string;
  let markdown: string | undefined;
  let attachment: Attachment;
  if (directory) {
    if (!response.attachmentHeader || response.contentType !== "application/octet-stream") malformed();
    try {
      attachment = readJson(decodeURIComponent(response.attachmentHeader));
    } catch {
      malformed();
    }
    const name = attachmentName(attachment?.filename);
    if (!name || name !== attachment.filename || attachment.fid !== fid ||
        response.body.length === 0 || response.body.length !== attachment.size) malformed();
    const saved = await saveDownloadedFile({
      filename: name, contentType: attachment.mimeType ?? "application/octet-stream", bytes: response.body,
    }, path.resolve(directory)).catch(() => {
      throw new RequestFailedError("FILE_SAVE_ERROR: could not save the attachment. Check the output directory.");
    });
    out = saved.localPath;
    filename = saved.filename;
  } else {
    const result = readJson(response.body.toString("utf8"));
    if (!result?.ok || result.attachment?.fid !== fid || typeof result.path !== "string" ||
        typeof result.filename !== "string" || typeof result.id !== "string" || !/^[a-f0-9]{64}$/.test(result.id)) malformed();
    attachment = result.attachment;
    out = result.path;
    filename = result.filename;
    markdown = "[查看附件](/api/attachments/" + result.id + ")";
  }
  if (shouldRenderJson(context, args.global)) {
    writeJson(context, { ok: true, fid, filename, out, attachment, markdown });
  } else {
    context.stdout("Saved " + attachment.size + " bytes to " + toSingleLine(out) + "\n" + (markdown ? markdown + "\n" : ""));
  }
  return EXIT_SUCCESS;
}

interface FileHit {
  messageId: string;
  time: number;
  timeIso: string | null;
  sender: string;
  attachment: Attachment;
  error?: string;
}

async function inspect(client: ApiClient, accountId: string, key: string, hit: FileHit) {
  const { fid } = hit.attachment;
  try {
    const response = await client.attachment({ action: "inspect", accountId, key, messageId: hit.messageId, fid });
    const result = readJson(response.body.toString("utf8"));
    if (!result?.ok || result.accountId !== accountId || result.attachment?.fid !== fid) malformed();
    hit.attachment = result.attachment;
  } catch (error) {
    if (!(error instanceof RequestFailedError) || error.code === "ACCOUNT_MISMATCH") throw error;
    hit.error = error.code ?? "DOWNLOAD_FAILED";
  }
}

function needsMetadata(a: Attachment) {
  return !a.filename || a.size === null || !a.mimeType;
}

/** Keep large messages --all walks bounded. The files command resolves every candidate. */
export async function fillRecentFiles(client: ApiClient, accountId: string, key: string, messages: CliMessage[]) {
  const recent = messages.filter(m => m.attachment && needsMetadata(m.attachment)).slice(-12);
  for (let i = 0; i < recent.length; i += 3) {
    await Promise.all(recent.slice(i, i + 3).map(async message => {
      if (!message.attachment) return;
      const hit = { ...message, attachment: message.attachment, messageId: message.id };
      await inspect(client, accountId, key, hit);
      message.attachment = hit.attachment;
    }));
  }
}

export async function runFiles(context: CliContext, argv: string[]) {
  const args = parseCommandArgs(argv, {
    account: { type: "string" }, days: { type: "string" }, search: { type: "string" },
    before: { type: "string" }, "max-pages": { type: "string" },
  }, FILES_USAGE);
  if (args.helpRequested) {
    context.stdout(FILES_HELP);
    return EXIT_SUCCESS;
  }
  expectNoExtraPositionals(args.positionals, 1, FILES_USAGE);
  const conversation = parseConversationKeyArgument(args.positionals[0], FILES_USAGE);
  const option = (name: string) => requireStringOption(args.values, name);
  const days = parseIntegerOption(option("days"), "--days", 0, 1, 3650, FILES_USAGE);
  const maxPages = parseIntegerOption(option("max-pages"), "--max-pages", 20, 1, 500, FILES_USAGE);
  let cursor = parseCursorOption(option("before"), FILES_USAGE);
  let accountId = accountOption(args, FILES_USAGE);
  const search = option("search")?.trim().toLowerCase();
  if (search === "") throw new UsageError("Empty --search", FILES_USAGE);
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - days + 1);
  const since = days ? start.getTime() / 1000 : 0;
  const { client } = await connectToDesktop(context, args.global.server);
  const seen = new Set<string>();
  const cursors = new Set<string>();
  const files: FileHit[] = [];
  const unresolved: { messageId: string; fid: string; error: string }[] = [];
  let pages = 0;
  let upstream = normalizeUpstream(null);
  let hasMore = false;
  let nextCursor: string | null = null;
  let missingDates = 0;
  while (pages < maxPages) {
    const page = await client.getJson<MessagesResponse>("/api/weibo/messages", {
      id: conversation.id, isGroup: conversation.isGroup, maxMid: cursor ?? "0", count: 100, accountId,
    });
    pages++;
    accountId ??= page.accountId;
    if (!accountId || page.accountId !== accountId || page.conversationKey !== conversation.key) {
      throw new RequestFailedError("ACCOUNT_MISMATCH: the active account or conversation changed");
    }
    upstream = mergeWorstUpstream(upstream, normalizeUpstream(page.upstream));
    const messages = page.messages.map(projectMessage);
    const candidates: { hit: FileHit; text: string }[] = [];
    for (const message of messages) {
      if (!message.attachment || !message.id || seen.has(message.id)) continue;
      seen.add(message.id);
      if (since && !message.time) missingDates++;
      if (message.time < since) continue;
      const { id, time, timeIso, sender, attachment, text } = message;
      candidates.push({ hit: { messageId: id, time, timeIso, sender, attachment }, text });
    }
    // Each metadata request opens a remote attachment. Bound concurrency even on file-heavy pages.
    for (let i = 0; i < candidates.length; i += 3) {
      const batch = candidates.slice(i, i + 3);
      await Promise.all(batch.map(({ hit }) => {
        const a = hit.attachment;
        if (needsMetadata(a) && upstream.status === "ok") return inspect(client, page.accountId, conversation.key, hit);
      }));
      for (const { hit, text } of batch) {
        const { filename, fid } = hit.attachment;
        if (hit.error || !filename) unresolved.push({ messageId: hit.messageId, fid, error: hit.error ?? "NAME_UNKNOWN" });
        if (!search || (filename ?? "").toLowerCase().includes(search) || text.toLowerCase().includes(search)) files.push(hit);
      }
    }

    const older = since && messages.length > 0 && messages.every(m => m.time > 0 && m.time < since);
    hasMore = page.hasMore && !older;
    nextCursor = hasMore && page.nextCursor && page.nextCursor !== cursor && !cursors.has(page.nextCursor)
      ? page.nextCursor : null;
    if (!nextCursor) break;
    cursors.add(nextCursor);
    cursor = nextCursor;
  }

  files.sort((a, b) => b.time - a.time);
  const exit = reportUpstream(context, upstream);
  const truncated = hasMore || upstream.status !== "ok" || missingDates > 0 || unresolved.length > 0;
  if (shouldRenderJson(context, args.global)) {
    writeJson(context, { ok: true, accountId, conversationKey: conversation.key, since: days ? start.toISOString() : null,
      count: files.length, pages, hasMore, nextCursor, truncated, missingDates, unresolved, upstream, files });
  } else {
    if (truncated) writeWarning(context, "Incomplete history or metadata. Use --json for details.");
    context.stdout(files.length ? renderTable(["FID", "TIME (UTC)", "SENDER", "BYTES", "FILENAME", "STATUS"],
      files.map(hit => [hit.attachment.fid, formatUtcTimestamp(hit.time), toSingleLine(hit.sender),
        String(hit.attachment.size ?? "?"), hit.attachment.filename ?? "?", hit.error ?? ""])) : "No matching files.\n");
  }
  return exit;
}
