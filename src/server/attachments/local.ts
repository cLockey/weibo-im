import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { attachmentMime, attachmentName } from "@/domain/im/attachment";
import { fileIdentity } from "@/server/file-download/file-identity";
import { saveAs } from "@/server/file-download/save-as";
import {
  downloadDirectoriesForLookup, MAX_FILE_BYTES, saveDownloadedFile, type DownloadedFile,
} from "@/server/file-download/service";
import { revealInExplorer } from "@/server/file-download/windows-reveal";
import { getDatabase } from "@/server/store/db";
import { InvalidParamsError, WeiboApiError } from "@/server/weibo/errors";
import { previewAttachment } from "./preview";

type Action = "info" | "open" | "reveal" | "saveAs" | "preview";
type LocalRecord = {
  localPath: string;
  filename: string;
  size: number;
  mimeType: string;
  identity: string;
  digest: string;
};

// This local index is independent of the message history and backup format. A
// card retains its own collision-resolved download even after a new download.
function index() {
  const db = getDatabase();
  db.exec(`create table if not exists agent_attachments (
    account_id text not null, id text not null, local_path text not null,
    filename text not null, size integer not null, mime_type text not null,
    identity text not null, digest text not null, primary key(account_id, id)
  )`);
  return db;
}

function digest(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function saveLocalAttachment(accountId: string, file: DownloadedFile, guard: () => void) {
  guard();
  const filename = attachmentName(file.filename);
  if (!filename) {
    throw new InvalidParamsError("附件文件名无效");
  }
  if (!file.bytes.byteLength || file.bytes.byteLength > MAX_FILE_BYTES) {
    throw new InvalidParamsError("附件大小无效");
  }
  const saved = await saveDownloadedFile({ ...file, filename });
  guard();
  const identity = fileIdentity(saved.identity);
  const localPath = path.resolve(saved.localPath);
  const id = randomBytes(32).toString("hex");
  const mime = attachmentMime(saved.filename, file.contentType) ?? "application/octet-stream";
  try {
    if (!identity) throw new Error("File identity unavailable");
    index().prepare(`insert into agent_attachments
      (account_id, id, local_path, filename, size, mime_type, identity, digest)
      values (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      accountId, id, localPath, saved.filename, saved.byteLength, mime, identity, digest(file.bytes),
    );
  } catch {
    throw new WeiboApiError("无法保存附件记录，请检查下载文件夹", 500, "FILE_RECORD_ERROR");
  }
  return { id, path: localPath, filename: saved.filename };
}

function changed(): never {
  throw new WeiboApiError("本地附件已被移动、删除或修改，请重新下载", 409, "FILE_TARGET_CHANGED");
}

async function verifiedFile(record: LocalRecord): Promise<DownloadedFile> {
  const { localPath, filename, size, identity } = record;
  if (path.basename(localPath) !== filename || !downloadDirectoriesForLookup().some(
    directory => path.join(path.resolve(directory), filename) === localPath,
  ) || !Number.isSafeInteger(size) || size <= 0 || size > MAX_FILE_BYTES) changed();

  // Bound reads even if the file grows and verify the actual handle, not just
  // its path. Only the exact downloaded bytes are ever passed to the preview.
  const check = (stat: BigIntStats) => {
    if (!stat.isFile() || stat.nlink !== BigInt(1) || stat.size !== BigInt(size) || fileIdentity(stat) !== identity) {
      changed();
    }
  };
  try {
    check(await lstat(localPath, { bigint: true }));
    const handle = await open(localPath, "r");
    try {
      const before = await handle.stat({ bigint: true });
      check(before);
      const bytes = Buffer.allocUnsafe(size);
      for (let offset = 0; offset < size;) {
        const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
        if (!bytesRead) changed();
        offset += bytesRead;
      }
      if (digest(bytes) !== record.digest) changed();
      const after = await lstat(localPath, { bigint: true });
      check(after);
      if (before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) changed();
      return { bytes, filename, contentType: record.mimeType };
    } finally {
      await handle.close();
    }
  } catch {
    changed();
  }
}

function canOpen(file: DownloadedFile) {
  if (process.platform !== "win32" && process.platform !== "darwin") return false;
  const extension = path.extname(file.filename).toLowerCase();
  const header = Buffer.from(file.bytes.subarray(0, 8)).toString("hex");
  const mime = attachmentMime(file.filename);
  const office = [".docx", ".xlsx", ".pptx"].includes(extension);
  const plain = [".txt", ".md", ".csv"].includes(extension);
  if (mime !== file.contentType && !(plain && file.contentType === "text/plain") &&
    !(office && file.contentType === "application/zip")) return false;
  if (extension === ".pdf") return header.startsWith("255044462d");
  if (office) return header.startsWith("504b0304");
  if ([".doc", ".xls", ".ppt"].includes(extension)) return header === "d0cf11e0a1b11ae1";
  return plain && !file.bytes.subarray(0, 8192).includes(0) &&
    !/^(4d5a|2321|7f454c46)/.test(header);
}

const run = promisify(execFile);

async function launch(localPath: string, reveal: boolean) {
  try {
    if (process.platform === "darwin") {
      const { HOME, TMPDIR, LANG } = process.env;
      await run("/usr/bin/open", reveal ? ["-R", localPath] : [localPath], {
        env: { NODE_ENV: process.env.NODE_ENV, HOME, TMPDIR, LANG },
      });
      return;
    }
    if (process.platform === "win32") {
      if (reveal) return await revealInExplorer(localPath);
      const { SystemRoot, USERPROFILE, TEMP, TMP, LOCALAPPDATA, APPDATA, ProgramFiles } = process.env;
      if (!SystemRoot) throw new Error("Missing system directory");
      // Only the fixed program is parsed. The path is a literal data value.
      const executable = path.join(SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      await run(executable, [
        "-NoProfile", "-NonInteractive", "-Command", "Invoke-Item -LiteralPath $env:WEIBO_OPEN_PATH -ErrorAction Stop",
      ], {
        windowsHide: true, timeout: 10_000,
        env: {
          NODE_ENV: process.env.NODE_ENV, SystemRoot, USERPROFILE, TEMP, TMP, LOCALAPPDATA, APPDATA, ProgramFiles,
          WEIBO_OPEN_PATH: localPath,
        },
      });
      return;
    }
  } catch {
    throw new WeiboApiError(reveal ? "无法定位本地附件" : "无法打开附件，请检查默认应用", 500,
      reveal ? "FILE_REVEAL_ERROR" : "FILE_OPEN_FAILED");
  }
  throw new WeiboApiError("当前系统不支持此文件操作", 501, "FILE_OPEN_UNSUPPORTED");
}

export async function localAttachmentAction(accountId: string, id: string, action: Action, guard: () => void) {
  guard();
  if (!/^[a-f0-9]{64}$/.test(id)) throw new InvalidParamsError("无效的附件编号");
  const record = index().prepare(`select local_path as localPath, filename, size, mime_type as mimeType,
    identity, digest from agent_attachments where account_id=? and id=?`).get(accountId, id) as LocalRecord | undefined;
  if (!record) throw new WeiboApiError("找不到该附件的下载记录", 404, "FILE_NOT_FOUND");

  const download = await verifiedFile(record);
  guard();
  const { filename, size, mimeType } = record;
  const file = { filename, size, mimeType, canOpen: canOpen(download) };
  switch (action) {
    case "info":
      return { file };
    case "open":
    case "reveal":
      if (action === "open" && !file.canOpen) {
        throw new WeiboApiError("此文件类型不支持直接打开，请在文件夹中查看", 403, "FILE_OPEN_UNSUPPORTED");
      }
      await launch(record.localPath, action === "reveal");
      guard();
      return { file };
    case "preview": {
      const preview = await previewAttachment(download);
      guard();
      return { file, preview };
    }
    case "saveAs": {
      const saved = await saveAs(filename, async () => {
        guard();
        return download;
      });
      guard();
      // A confirmed in-place Save As publishes the same bytes under a new
      // file identity. Bind this card only to that exact replacement.
      if (saved && !path.relative(record.localPath, saved.saved.localPath)) {
        const identity = fileIdentity(saved.saved.identity);
        if (!identity || !index().prepare(`update agent_attachments set identity=?
          where account_id=? and id=? and identity=?`).run(identity, accountId, id, record.identity).changes) changed();
      }
      return { file, cancelled: !saved };
    }
    default:
      throw new InvalidParamsError("不支持的附件操作");
  }
}
