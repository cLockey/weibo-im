import { open, mkdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  type ValidatedFileTarget,
  validateFileRedirectUrl,
  validateFileUrl,
} from "./validator";
import {
  SessionMissingError,
  UpstreamNetworkError,
  UpstreamProtocolError,
  UpstreamTimeoutError,
  WeiboApiError,
} from "../weibo/errors";

export interface DownloadedFile {
  bytes: Uint8Array;
  contentType: string;
  filename: string;
}

export interface FileMetadata {
  byteLength: number | null;
  contentType: string;
  filename: string;
}

export interface SavedFile {
  byteLength: number;
  filename: string;
  /** Server-only destination. Route responses deliberately omit it. */
  localPath: string;
}

export const MAX_FILE_BYTES = 100 * 1024 * 1024;
const MAX_REDIRECT_HOPS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function fallbackFilename(target: URL): string {
  const fid = target.searchParams.get("fid")?.replace(/[^a-zA-Z0-9_-]/g, "");
  return fid ? `weibo-file-${fid}` : "weibo-file";
}

/** Prevent a hostile upstream header from choosing a path, an empty name, or a response header. */
export function safeFilename(contentDisposition: string | null, fallback: string): string {
  const encoded = contentDisposition?.match(/filename\*\s*=\s*UTF-8''([^;]+)/i)?.[1];
  const plain = contentDisposition?.match(/filename\s*=\s*(?:"([^"]*)"|([^;\s]*))/i);
  const decodePercentEncoding = (value: string, maximumPasses: number): string => {
    let decoded = value;
    for (let pass = 0; pass < maximumPasses && /%[0-9a-f]{2}/i.test(decoded); pass += 1) {
      try {
        const next = decodeURIComponent(decoded);
        if (next === decoded) break;
        decoded = next;
      } catch {
        return "";
      }
    }
    return decoded;
  };

  // RFC 5987 `filename*` is encoded once. Weibo has also emitted both a percent-encoded legacy
  // `filename=` value and a double-encoded `filename*`; accepting at most two passes handles those
  // observed forms without turning this parser into an unbounded decoder.
  let candidate = encoded ? decodePercentEncoding(encoded, 2) : "";
  if (!candidate) {
    const legacy = plain?.[1] ?? plain?.[2] ?? "";
    candidate = decodePercentEncoding(legacy, 1) || legacy;
  }
  candidate = candidate.replace(/[\u0000-\u001f\u007f]/g, "").replace(/[\\/]/g, "").trim();
  return candidate.length > 0 && candidate.length <= 180 ? candidate : fallback;
}

async function fetchFile(target: ValidatedFileTarget, sessionCookie?: string | null): Promise<Response> {
  const headers: Record<string, string> = {
    Referer: "https://api.weibo.com/chat",
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130 Safari/537.36",
    Accept: "application/octet-stream,*/*;q=0.8",
  };
  if (target.category === "authenticated-file" && sessionCookie) {
    headers.Cookie = sessionCookie;
  }
  try {
    return await fetch(target.url, {
      method: "GET",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error: unknown) {
    if (error instanceof DOMException && error.name === "TimeoutError") {
      throw new UpstreamTimeoutError();
    }
    throw new UpstreamNetworkError(error instanceof Error ? error.message : "File fetch failed");
  }
}

async function readBoundedFile(response: Response): Promise<Uint8Array> {
  const declaredLength = Number(response.headers.get("content-length") || 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_FILE_BYTES) {
    await response.body?.cancel();
    throw new UpstreamProtocolError("File is too large to download");
  }
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_FILE_BYTES) {
      throw new UpstreamProtocolError("File is empty or too large to download");
    }
    return bytes;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      byteLength += value.byteLength;
      if (byteLength > MAX_FILE_BYTES) {
        await reader.cancel("File exceeds download limit");
        throw new UpstreamProtocolError("File is too large to download");
      }
      chunks.push(value);
    }
  } catch (error: unknown) {
    if (error instanceof WeiboApiError) throw error;
    throw new UpstreamNetworkError(error instanceof Error ? error.message : "File response stream failed");
  } finally {
    reader.releaseLock();
  }
  if (byteLength === 0) throw new UpstreamProtocolError("Downloaded file is empty");

  const bytes = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

interface OpenedFileResponse extends FileMetadata {
  response: Response;
}

function declaredFileLength(response: Response): number | null {
  const header = response.headers.get("content-length");
  if (!header) return null;
  const byteLength = Number(header);
  if (!Number.isSafeInteger(byteLength) || byteLength < 0) {
    throw new UpstreamProtocolError("Remote file size is invalid");
  }
  if (byteLength > MAX_FILE_BYTES) {
    throw new UpstreamProtocolError("File is too large to download");
  }
  return byteLength;
}

/** Opens only an attachment and follows at most three validated public-CDN redirects. */
async function openFileResponse(
  rawUrl: string,
  sessionCookie?: string | null
): Promise<OpenedFileResponse> {
  if (!sessionCookie || sessionCookie.trim().length === 0) {
    throw new SessionMissingError("Authentication required for file download");
  }

  const initialTarget = validateFileUrl(rawUrl);
  const fallback = fallbackFilename(initialTarget.url);
  let currentTarget = initialTarget;
  let remainingRedirects = MAX_REDIRECT_HOPS;
  let response: Response;
  let contentDisposition: string | null = null;

  for (;;) {
    response = await fetchFile(currentTarget, sessionCookie);
    contentDisposition = response.headers.get("content-disposition") || contentDisposition;
    if (!REDIRECT_STATUSES.has(response.status)) break;
    if (remainingRedirects-- === 0) {
      await response.body?.cancel();
      throw new UpstreamNetworkError("File download followed too many redirects");
    }
    const location = response.headers.get("location");
    if (!location) {
      await response.body?.cancel();
      throw new UpstreamProtocolError("Redirect without a location header");
    }
    try {
      currentTarget = validateFileRedirectUrl(new URL(location, currentTarget.url).toString());
    } catch {
      await response.body?.cancel();
      throw new UpstreamNetworkError("Redirect target is not a permitted file host");
    }
    await response.body?.cancel();
  }

  if (!response.ok) {
    await response.body?.cancel();
    throw new UpstreamNetworkError(`Remote file fetch returned HTTP status ${response.status}`);
  }
  const contentType = (response.headers.get("content-type") || "application/octet-stream")
    .toLowerCase().split(";", 1)[0].trim();
  if (contentType === "text/html" || contentType === "application/xhtml+xml") {
    await response.body?.cancel();
    throw new UpstreamProtocolError("Remote response is not a downloadable file");
  }

  let byteLength: number | null;
  try {
    byteLength = declaredFileLength(response);
  } catch (error: unknown) {
    await response.body?.cancel();
    throw error;
  }

  return {
    response,
    byteLength,
    contentType: contentType || "application/octet-stream",
    filename: safeFilename(contentDisposition, fallback),
  };
}

/** Reads trusted filename and size headers without retaining the attachment body. */
export async function inspectFile(
  rawUrl: string,
  sessionCookie?: string | null
): Promise<FileMetadata> {
  const opened = await openFileResponse(rawUrl, sessionCookie);
  await opened.response.body?.cancel();
  return {
    byteLength: opened.byteLength,
    contentType: opened.contentType,
    filename: opened.filename,
  };
}

/** Downloads the validated attachment into bounded server memory. */
export async function downloadFile(
  rawUrl: string,
  sessionCookie?: string | null
): Promise<DownloadedFile> {
  const opened = await openFileResponse(rawUrl, sessionCookie);

  return {
    bytes: await readBoundedFile(opened.response),
    contentType: opened.contentType,
    filename: opened.filename,
  };
}

export function downloadDirectory(): string {
  return process.env.WEIBO_IM_DOWNLOAD_DIR?.trim() ||
    process.env.WEIBO_DESKTOP_DOWNLOAD_DIR?.trim() ||
    path.join(homedir(), "Downloads");
}

/** Keeps files saved by older builds discoverable after Windows Downloads is redirected. */
export function downloadDirectoriesForLookup(directory = downloadDirectory()): string[] {
  const directories = [directory];
  if (process.env.WEIBO_IM_DOWNLOAD_DIR?.trim()) return directories;

  const legacyDirectory = path.join(homedir(), "Downloads");
  if (!directories.some((candidate) => path.resolve(candidate) === path.resolve(legacyDirectory))) {
    directories.push(legacyDirectory);
  }
  return directories;
}

export function backupDownloadDirectory(): string {
  return process.env.WEIBO_IM_DOWNLOAD_DIR?.trim() || process.env.WEIBO_DESKTOP_DOWNLOAD_DIR?.trim() || downloadDirectory();
}

function collisionFilename(filename: string, attempt: number): string {
  if (attempt === 0) return filename;
  const extension = path.extname(filename);
  const stem = filename.slice(0, filename.length - extension.length) || "weibo-file";
  return `${stem} (${attempt})${extension}`;
}

/** Persists bytes before reporting success; existing downloads are never overwritten. */
export async function saveDownloadedFile(
  file: DownloadedFile,
  directory = downloadDirectory()
): Promise<SavedFile> {
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
  } catch {
    throw new WeiboApiError("无法创建下载文件夹", 500, "FILE_SAVE_ERROR");
  }

  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    const filename = collisionFilename(file.filename, attempt);
    const destination = path.join(directory, filename);
    let handle;
    try {
      handle = await open(destination, "wx", 0o600);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw new WeiboApiError("无法在下载文件夹创建文件", 500, "FILE_SAVE_ERROR");
    }

    try {
      await handle.writeFile(file.bytes);
      await handle.sync();
    } catch {
      await handle.close().catch(() => undefined);
      await unlink(destination).catch(() => undefined);
      throw new WeiboApiError("文件写入失败，请重试", 500, "FILE_SAVE_ERROR");
    }
    await handle.close();
    return { byteLength: file.bytes.byteLength, filename, localPath: destination };
  }

  throw new WeiboApiError("下载文件夹中同名文件过多", 500, "FILE_SAVE_ERROR");
}
