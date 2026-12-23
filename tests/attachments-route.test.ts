import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/attachments/route";
import { projectMessage } from "@/cli/project";
import { weiboFileUrl } from "@/domain/im/message";
import { toUpsert } from "@/server/im/history";
import { getDatabase, resetStoreForTests, upsertMessages } from "@/server/store";
import { normalizeMessage } from "@/server/weibo/normalize";

const fetchFile = vi.hoisted(() => vi.fn());
vi.mock("@/server/file-download/raw-response", async importOriginal => ({
  ...await importOriginal<typeof import("@/server/file-download/raw-response")>(),
  requestAttachment: fetchFile,
}));

const fid = "5379052739498940";
const filename = "拾象 AI 讨论.txt";
const raw = { id: "19", time: 1800000000, text: "分享文件", media_type: 5, fids: [fid] };
const account = "uid:21";
const cookie = "SUB=synthetic-test";
const content = Buffer.from("示例文件\n仅用于测试");
const origin = "http://127.0.0.1:3000";
let dir: string;
function upstream(statusCode = 200, headers: Record<string, string> = {}) {
  return Object.assign(Readable.from([content]), {
    complete: true, statusCode, headers: {
      "content-length": String(content.length),
      "content-type": "application/octet-stream",
      "content-disposition": "attachment; filename*=UTF-8''" + encodeURIComponent(filename),
      ...headers,
    },
  });
}
function request(body: object, from = origin) {
  return POST(new NextRequest(origin + "/api/attachments", {
    method: "POST", headers: { host: "127.0.0.1:3000", origin: from, "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
}
function seed(owner = account, message = raw) {
  upsertMessages(owner, "group:123", [toUpsert(message)], 1);
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "attachments-api-"));
  vi.stubEnv("WEIBO_IM_DB", ":memory:");
  vi.stubEnv("WEIBO_COOKIE", cookie);
  vi.stubEnv("WEIBO_ACCOUNT_ID", "21");
  vi.stubEnv("WEIBO_IM_DOWNLOAD_DIR", dir);
  resetStoreForTests();
  fetchFile.mockReset().mockImplementation(() => upstream());
});
afterEach(() => {
  resetStoreForTests();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("projects file metadata without labeling a picture, a recall or a quoted ID as a file", () => {
  expect(projectMessage(normalizeMessage({ ...raw, file_name: "报告.pdf", file_size: "456" }))).toMatchObject({
    imageUrl: null, type: "file", attachment: { fid, filename: "报告.pdf", size: 456, mimeType: "application/pdf" },
  });
  expect(projectMessage(normalizeMessage(raw)).attachment).toEqual({ fid, filename: null, size: null, mimeType: null });
  const legacy = { ...raw, fids: undefined, imageUrl: weiboFileUrl(fid) + "&extra=private" };
  expect(projectMessage(legacy)).toMatchObject({ attachment: { fid }, fileUrl: weiboFileUrl(fid) });
  expect(projectMessage({ ...legacy, imageUrl: "https://example.com/2/mss/msget?fid=" + fid }).attachment).toBeUndefined();
  for (const extra of [{ media_type: 1 }, { recall_status: 1 }, { media_type: undefined, source_msg: raw },
    { fids: [fid, "123"] }, { fids: [Number.MAX_SAFE_INTEGER + 2] }]) {
    expect(projectMessage(normalizeMessage({ ...raw, ...extra })).attachment).toBeUndefined();
  }
});

it("uses only the current account's active file messages, and a server-constructed URL", async () => {
  seed("uid:22");
  seed(account, { ...raw, text: fid, fids: ["555"] });
  expect((await request({ action: "download", fid })).status).toBe(403);
  expect((await request({ action: "download", fid: weiboFileUrl(fid) })).status).toBe(400);
  expect((await request({ action: "inspect", fid: "555", key: "dm:1", messageId: "19" })).status).toBe(403);
  expect((await request({ action: "download", fid: "555" }, "https://other.example")).status).toBe(403);
  expect((await request({ action: "download", fid: "555", accountId: "uid:22" })).status).toBe(409);
  expect(fetchFile).not.toHaveBeenCalled();
  seed(account, { ...raw, id: "20" });
  const result = await request({ action: "inspect", fid, key: "group:123", messageId: "20", url: "https://other.example" });
  expect(await result.json()).toEqual({ ok: true, accountId: account,
    attachment: { fid, filename, size: content.length, mimeType: "text/plain" } });
  const [target, options] = fetchFile.mock.calls[0];
  expect(target.url.href).toBe(weiboFileUrl(fid));
  expect(options.headers.Cookie).toBe(cookie);
  expect(readdirSync(dir)).toEqual([]);
});

it("exports without writing a server path and verifies a desktop download through preview", async () => {
  seed();
  const exported = await request({ action: "export", fid, out: "other" });
  expect(exported.headers.get("content-type")).toBe("application/octet-stream");
  expect(JSON.parse(decodeURIComponent(exported.headers.get("x-weibo-attachment")!))).toMatchObject({ filename, fid });
  expect(Buffer.from(await exported.arrayBuffer())).toEqual(content);
  expect(readdirSync(dir)).toEqual([]);
  const result = await (await request({ action: "download", fid })).json();
  expect(result.id).toMatch(/^[a-f0-9]{64}$/);
  expect(JSON.stringify(result)).not.toContain(cookie);
  expect(readFileSync(join(dir, filename))).toEqual(content);
  expect(await (await request({ action: "preview", id: result.id })).json()).toMatchObject({
    preview: { text: content.toString(), truncated: false },
  });
  expect((await request({ action: "open", id: result.path })).status).toBe(400);
  vi.stubEnv("WEIBO_ACCOUNT_ID", "22");
  expect((await request({ action: "info", id: result.id })).status).toBe(404);
});

it.each(["switch", "recall"])("rejects a %s during the transfer before publishing any bytes", async change => {
  seed();
  fetchFile.mockImplementation(() => {
    if (change === "switch") vi.stubEnv("WEIBO_ACCOUNT_ID", "22");
    else getDatabase().exec("update messages set is_recalled=1");
    return upstream();
  });
  expect((await request({ action: "download", fid })).status).toBe(change === "switch" ? 409 : 403);
  expect(readdirSync(dir)).toEqual([]);
});

it.each([[403, "FILE_FORBIDDEN"], [410, "FILE_EXPIRED"], [500, "UPSTREAM_ERROR"]] as const)(
  "distinguishes remote %i without saving its body", async (status, code) => {
    seed();
    fetchFile.mockImplementation(() => upstream(status));
    const result = await (await request({ action: "download", fid })).json();
    expect(result.error.code).toBe(code);
    expect(JSON.stringify(result)).not.toContain(cookie);
    expect(readdirSync(dir)).toEqual([]);
  },
);
