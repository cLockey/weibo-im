import { Uint8ArrayReader, ZipReader, type FileEntry } from "@zip.js/zip.js";
import type { DownloadedFile } from "@/server/file-download/service";
import { WeiboApiError } from "@/server/weibo/errors";

const MAX_CHARS = 16_000;
const MAX_PREVIEW_BYTES = 32 * 1024 * 1024;
const MAX_PAGES = 40;
const MAX_ENTRIES = 2_000;
const MAX_XML_BYTES = 8 * 1024 * 1024;

function tooLarge(): never {
  throw new WeiboApiError("文件内容超过安全预览上限，请在本地查看。", 413, "PREVIEW_TOO_LARGE");
}

/** Return plain text only. Cap it during extraction too, especially for
 * repeated spreadsheet string references. */
class TextPreview {
  private text = "";
  truncated = false;

  append(value: string) {
    const room = MAX_CHARS - this.text.length;
    if (value.length > room) this.truncated = true;
    this.text += value.slice(0, room);
  }

  result(empty = "未提取到可预览的文字。") {
    const text = this.text.replace(/[\p{Cc}\p{Cf}]/gu, c => "\r\n\t".includes(c) ? c : "")
      .replace(/[\uD800-\uDBFF]$/, "").trim();
    if (!text) throw new WeiboApiError(empty, 422, "PREVIEW_NO_TEXT");
    return { text, truncated: this.truncated };
  }
}

async function pdfPreview(bytes: Uint8Array) {
  if (!Buffer.from(bytes.subarray(0, 1024)).includes("%PDF-")) throw new Error("Invalid PDF");
  const { getResolvedPDFJS } = await import("unpdf");
  const { getDocument } = await getResolvedPDFJS();
  // Supply only an owned buffer, never a URL, rendering context or external font/CMap paths.
  const options = {
    data: new Uint8Array(bytes),
    isEvalSupported: false, useWorkerFetch: false, useWasm: false, useSystemFonts: false,
    enableXfa: false, disableFontFace: true, disableRange: true, disableStream: true,
    disableAutoFetch: true, maxImageSize: 0, verbosity: 0,
  };
  const task = getDocument(options);
  const preview = new TextPreview();
  try {
    const pdf = await task.promise;
    for (let i = 1; i <= Math.min(pdf.numPages, MAX_PAGES) && !preview.truncated; i++) {
      const page = await pdf.getPage(i);
      const reader = page.streamTextContent().getReader();
      try {
        while (!preview.truncated) {
          const { value, done } = await reader.read();
          if (done) break;
          for (const item of value.items) {
            if (typeof item.str !== "string") continue;
            preview.append(item.str);
            if (item.hasEOL) preview.append("\n");
            if (preview.truncated) break;
          }
        }
      } finally {
        await reader.cancel();
        page.cleanup();
      }
      preview.append("\n");
    }
    preview.truncated ||= pdf.numPages > MAX_PAGES;
    return preview.result("PDF 中未提取到文字，可能是扫描件，需要先进行文字识别。");
  } finally {
    await task.destroy();
  }
}

const codec = { useWebWorkers: false, useCompressionStream: true, strictness: "strict" } as const;

async function readXml(entry: FileEntry) {
  if (entry.encrypted || entry.symlink) throw new Error("Invalid Office part");
  const chunks: Uint8Array[] = [];
  let size = 0;
  await entry.getData(new WritableStream<Uint8Array>({
    write(chunk) {
      size += chunk.byteLength;
      if (size > entry.uncompressedSize || size > MAX_XML_BYTES) tooLarge();
      chunks.push(chunk);
    },
  }), { ...codec, checkSignature: true, checkOverlappingEntry: true });
  if (size !== entry.uncompressedSize) throw new Error("Incomplete Office part");
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size));
}

const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function xmlText(text: string) {
  return text.replace(/&(amp|lt|gt|quot|apos|#\d{1,7}|#x[\da-fA-F]{1,6});/g, (_, id: string) => {
    if (id[0] !== "#") return entities[id];
    const code = id[1] === "x" ? parseInt(id.slice(2), 16) : Number(id.slice(1));
    return code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "";
  });
}

/** Advance past comments in one pass, including in malformed input. */
function* xmlTokens(xml: string) {
  let start = 0;
  while (start < xml.length) {
    const open = xml.indexOf("<", start);
    if (open < 0) break;
    if (open > start) yield xml.slice(start, open);
    const comment = xml.startsWith("<!--", open);
    const end = comment ? "-->" : ">";
    const close = xml.indexOf(end, open + (comment ? 4 : 1));
    if (close < 0) throw new Error("Incomplete XML tag");
    start = close + end.length;
    if (!comment) yield xml.slice(open, start);
  }
}

/** Only the text-bearing Office tags are relevant. Don't resolve relationships,
 * external entities, embedded objects, styles or formulas. */
function officeText(xml: string, part: string, shared: string[], preview: TextPreview) {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error("Unexpected XML declaration");
  const sheet = part.startsWith("xl/");
  let reading = false;
  let cell = "";
  let type = "";
  for (const token of xmlTokens(xml)) {
    if (preview.truncated) break;
    if (!token.startsWith("<")) {
      if (!reading) continue;
      const value = xmlText(token);
      if (sheet) cell += value;
      else preview.append(value);
      continue;
    }
    const tag = token.slice(1, -1);
    const match = /^(\/?)(?:[\w.-]+:)?([\w.-]+)/.exec(tag);
    if (!match) continue;
    const [, end, name] = match;
    const selfClosing = tag.endsWith("/");
    if (name === "t" || (sheet && name === "v")) {
      reading = !end && !selfClosing;
    } else if (!sheet) {
      if ((name === "p" && end) || (name === "br" && !end)) preview.append("\n");
      if (name === "tab" && !end) preview.append("\t");
    } else if (name === "si" || name === "c") {
      if (!end) {
        cell = "";
        type = /\st\s*=\s*["']([^"']*)["']/.exec(tag)?.[1] ?? "";
      }
      if (!end && !selfClosing) continue;
      if (name === "si") {
        if (shared.length >= 100_000) tooLarge();
        shared.push(cell);
      } else {
        const value = type === "s" ? (/^\d+$/.test(cell) ? shared[Number(cell)] : undefined) : cell;
        if (value) preview.append(value);
        preview.append("\t");
      }
    } else if (name === "row" && end) {
      preview.append("\n");
    }
  }
}

const parts = {
  docx: /^word\/document\.xml$/,
  pptx: /^ppt\/slides\/slide\d+\.xml$/,
  xlsx: /^xl\/(?:sharedStrings|worksheets\/sheet\d+)\.xml$/,
};

const mimeFormats = new Map([
  ["application/pdf", "pdf"],
  ["application/zip", "zip"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx"],
  ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "pptx"],
  ["application/json", "json"], ["text/plain", "txt"], ["text/csv", "csv"], ["text/markdown", "md"],
]);

async function archivePreview(bytes: Uint8Array, format: keyof typeof parts | "zip") {
  const zip = new ZipReader(new Uint8ArrayReader(bytes), codec);
  const preview = new TextPreview();
  const documents = new Map<string, FileEntry>();
  try {
    let count = 0;
    for await (const entry of zip.getEntriesGenerator()) {
      if (++count > MAX_ENTRIES) {
        preview.truncated = true;
        break;
      }
      if (entry.directory) continue;
      if (format === "zip") {
        // No entry bytes are opened for an ordinary ZIP, including nested archives.
        preview.append(entry.filename.replace(/[\p{Cc}\p{Cf}]/gu, "") + "\n");
        if (preview.truncated) break;
      } else if (parts[format].test(entry.filename)) {
        if (documents.has(entry.filename)) throw new Error("Duplicate Office part");
        documents.set(entry.filename, entry);
      }
    }
    if (format === "zip") return preview.result("压缩包中没有可列出的文件。");
    if (preview.truncated) tooLarge();
    const entries = [...documents.values()].sort((a, b) => a.filename.localeCompare(b.filename, "en", { numeric: true }));
    const shared: string[] = [];
    let remaining = 2 * MAX_XML_BYTES;
    let pages = 0;
    for (const entry of entries) {
      const strings = entry.filename === "xl/sharedStrings.xml";
      if (!strings && ++pages > MAX_PAGES) {
        preview.truncated = true;
        break;
      }
      if (!Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize < 0 ||
          entry.uncompressedSize > Math.min(remaining, MAX_XML_BYTES)) tooLarge();
      remaining -= entry.uncompressedSize;
      officeText(await readXml(entry), entry.filename, shared, preview);
      if (!strings) preview.append("\n");
      if (preview.truncated) break;
    }
    return preview.result();
  } finally {
    await zip.close();
  }
}

function plainTextPreview(bytes: Uint8Array) {
  const preview = new TextPreview();
  const prefix = bytes.subarray(0, MAX_CHARS * 4 + 4);
  const decode = (encoding: string) => new TextDecoder(encoding, { fatal: true })
    .decode(prefix, { stream: prefix.length < bytes.length });
  let text: string;
  if (prefix[0] === 0xff && prefix[1] === 0xfe) text = decode("utf-16le");
  else if (prefix[0] === 0xfe && prefix[1] === 0xff) text = decode("utf-16be");
  else {
    try { text = decode("utf-8"); }
    catch { text = decode("gb18030"); }
  }
  if (text.includes("\0")) throw new Error("Binary data");
  preview.append(text);
  return preview.result();
}

export async function previewAttachment(file: DownloadedFile): Promise<{ text: string; truncated: boolean }> {
  const { bytes, filename } = file;
  if (bytes.byteLength > MAX_PREVIEW_BYTES) tooLarge();
  const mime = file.contentType.toLowerCase().split(";", 1)[0].trim();
  const extension = /\.([a-z0-9]+)$/i.exec(filename)?.[1].toLowerCase() ?? mimeFormats.get(mime);
  try {
    if (extension === "pdf") return await pdfPreview(bytes);
    if (extension === "zip" || extension === "docx" || extension === "pptx" || extension === "xlsx") {
      return await archivePreview(bytes, extension);
    }
    if (extension && /^(txt|md|markdown|csv|tsv|log|json|jsonl|xml|yaml|yml)$/.test(extension)) {
      return plainTextPreview(bytes);
    }
    throw new WeiboApiError("暂不支持预览此文件格式，请在本地查看。", 415, "PREVIEW_UNSUPPORTED");
  } catch (error) {
    if (error instanceof WeiboApiError) throw error;
    throw new WeiboApiError("无法提取文字，请检查文件是否损坏、加密或格式不符。", 422, "PREVIEW_FAILED");
  }
}
