import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { localAttachmentAction, saveLocalAttachment } from "@/server/attachments/local";
import { getDatabase, resetStoreForTests } from "@/server/store/db";
import { WeiboApiError } from "@/server/weibo/errors";

const { launch, reveal, dialog, preview } = vi.hoisted(() => ({
  launch: vi.fn(), reveal: vi.fn(), dialog: vi.fn(), preview: vi.fn(),
}));
vi.mock("node:child_process", () => ({ execFile: launch }));
vi.mock("@/server/file-download/windows-reveal", () => ({ revealInExplorer: reveal }));
vi.mock("@/server/file-download/save-dialog", () => ({ saveDialog: dialog }));
vi.mock("@/server/attachments/preview", () => ({ previewAttachment: preview }));

const owner = "uid:123";
const guard = () => {};
const fixture = {
  filename: "AI 讨论 [最终] & $report.pdf",
  bytes: Buffer.from("%PDF-1.4 synthetic"),
  contentType: "application/pdf",
};
const save = () => saveLocalAttachment(owner, fixture, guard);
let root: string;
let downloads: string;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "agent-attachment-"));
  downloads = path.join(root, "下载");
  vi.stubEnv("WEIBO_IM_DOWNLOAD_DIR", downloads);
  vi.stubEnv("WEIBO_IM_DB", path.join(root, "db.sqlite"));
  vi.stubEnv("WEIBO_COOKIE", "SUB=fixture");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  resetStoreForTests();
  rmSync(root, { recursive: true, force: true });
});

it("persists account-scoped IDs, protects collisions and never launches a download", async () => {
  const first = await save();
  const second = await save();
  expect(first.id).toMatch(/^[a-f0-9]{64}$/);
  expect(second.id).not.toBe(first.id);
  expect(first.path).toBe(path.join(downloads, fixture.filename));
  expect(second.filename).toBe("AI 讨论 [最终] & $report (1).pdf");
  expect(readFileSync(first.path)).toEqual(fixture.bytes);
  expect(readFileSync(second.path)).toEqual(fixture.bytes);
  resetStoreForTests();
  await expect(localAttachmentAction(owner, first.id, "info", guard)).resolves.toEqual({
    file: {
      filename: fixture.filename, size: fixture.bytes.byteLength, mimeType: "application/pdf",
      canOpen: ["win32", "darwin"].includes(process.platform),
    },
  });
  for (const action of ["info", "open", "saveAs", "preview", "reveal"] as const) {
    await expect(localAttachmentAction("uid:456", first.id, action, guard)).rejects.toMatchObject({
      errorCode: "FILE_NOT_FOUND",
    });
  }
  await expect(localAttachmentAction(owner, first.path, "open", guard)).rejects.toMatchObject({
    errorCode: "INVALID_PARAMS",
  });
  expect(launch).not.toHaveBeenCalled();
  expect(reveal).not.toHaveBeenCalled();
  expect(dialog).not.toHaveBeenCalled();
  expect(preview).not.toHaveBeenCalled();
});

it("only launches an explicitly opened document, passing a literal path and no credential", async () => {
  const saved = await save();
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  vi.stubEnv("SystemRoot", "C:\\Windows");
  launch.mockImplementationOnce((_file, _args, _options, done) => done(null, {}));
  await localAttachmentAction(owner, saved.id, "open", guard);
  expect(launch).toHaveBeenCalledOnce();
  const [exe, args, options] = launch.mock.calls[0];
  expect(exe).toMatch(/powershell\.exe$/);
  expect(args.join(" ")).not.toContain(fixture.filename);
  expect(options.env.WEIBO_OPEN_PATH).toBe(saved.path);
  expect(options.env).not.toHaveProperty("WEIBO_COOKIE");
  await localAttachmentAction(owner, saved.id, "reveal", guard);
  expect(reveal).toHaveBeenCalledWith(saved.path);
});

it.each([
  ["report.pdf.exe", "%PDF-fixture"],
  ["script.ps1", "test"],
  ["link.lnk", "test"],
  ["report.docm", "PK\x03\x04"],
  ["report.pdf", "MZbinary"],
  ["report.txt", "#!script"],
  ["report.zip", "PK\x03\x04"],
])("keeps %s downloadable but refuses direct execution", async (filename, content) => {
  const saved = await saveLocalAttachment(owner, {
    filename, bytes: Buffer.from(content), contentType: "application/octet-stream",
  }, guard);
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  const result = await localAttachmentAction(owner, saved.id, "info", guard);
  expect(result.file.canOpen).toBe(false);
  await expect(localAttachmentAction(owner, saved.id, "open", guard)).rejects.toMatchObject({
    errorCode: "FILE_OPEN_UNSUPPORTED",
  });
  expect(launch).not.toHaveBeenCalled();
});

it("uses verified bytes for preview and the native save dialog", async () => {
  const { id } = await save();
  const text = { text: "文档预览", truncated: false };
  preview.mockResolvedValueOnce(text);
  await expect(localAttachmentAction(owner, id, "preview", guard)).resolves.toMatchObject({ preview: text });
  expect(preview).toHaveBeenCalledWith(fixture);
  const target = path.join(root, "copy.pdf");
  dialog.mockResolvedValueOnce(null).mockResolvedValueOnce(target);
  await expect(localAttachmentAction(owner, id, "saveAs", guard)).resolves.toMatchObject({ cancelled: true });
  await expect(localAttachmentAction(owner, id, "saveAs", guard)).resolves.toMatchObject({ cancelled: false });
  expect(readFileSync(target)).toEqual(fixture.bytes);
  expect(launch).not.toHaveBeenCalled();
});

it("retains the card after a confirmed Save As onto the original file", async () => {
  const saved = await save();
  dialog.mockResolvedValueOnce(saved.path).mockResolvedValueOnce(true);
  await expect(localAttachmentAction(owner, saved.id, "saveAs", guard)).resolves.toMatchObject({ cancelled: false });
  await expect(localAttachmentAction(owner, saved.id, "info", guard)).resolves.toMatchObject({
    file: { filename: fixture.filename },
  });
  expect(readFileSync(saved.path)).toEqual(fixture.bytes);
});

it.each(["replace", "edit", "move", "outside"])("rejects an invalid local file after %s", async mutation => {
  const saved = await save();
  const other = path.join(root, saved.filename);
  if (mutation === "edit") writeFileSync(saved.path, Buffer.alloc(fixture.bytes.length));
  else renameSync(saved.path, other);
  if (mutation === "replace") writeFileSync(saved.path, fixture.bytes);
  if (mutation === "outside") {
    getDatabase().prepare("update agent_attachments set local_path=? where id=?").run(other, saved.id);
  }
  await expect(localAttachmentAction(owner, saved.id, "preview", guard)).rejects.toMatchObject({
    errorCode: "FILE_TARGET_CHANGED",
  });
  expect(preview).not.toHaveBeenCalled();
});

it("rechecks the account before disk writes, after native dialogs and before returning text", async () => {
  let switched = true;
  const check = () => {
    if (switched) throw new WeiboApiError("账号已切换", 409, "ACCOUNT_MISMATCH");
  };
  await expect(saveLocalAttachment(owner, fixture, check)).rejects.toMatchObject({ errorCode: "ACCOUNT_MISMATCH" });
  expect(readdirSync(root)).toEqual([]);
  switched = false;
  const { id } = await save();
  dialog.mockImplementationOnce(async () => {
    switched = true;
    return path.join(root, "other.pdf");
  });
  await expect(localAttachmentAction(owner, id, "saveAs", check)).rejects.toMatchObject({ errorCode: "ACCOUNT_MISMATCH" });
  expect(readdirSync(root)).not.toContain("other.pdf");
  switched = false;
  preview.mockImplementationOnce(async () => {
    switched = true;
    return { text: "private", truncated: false };
  });
  await expect(localAttachmentAction(owner, id, "preview", check)).rejects.toMatchObject({ errorCode: "ACCOUNT_MISMATCH" });
});
