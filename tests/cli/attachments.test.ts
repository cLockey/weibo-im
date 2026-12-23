import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { runCli } from "@/cli/run";
import { createTestContext, makeMessagesResponse, startMockServer, type MockServer } from "./helpers";

const fid = "5379052739498940";
const file = { id: "520", media_type: 5, fids: [fid], time: Math.floor(Date.now() / 1000), text: "分享文件" };
const filename = "拾象 AI 重要信号.pdf";
const bytes = Buffer.from("%PDF-synthetic");
const attachment = { fid, filename, size: bytes.length, mimeType: "application/pdf" };
const accountId = "uid:5566";
const id = "97".repeat(32);
const endpoint = "/api/attachments";
const messages = "/api/weibo/messages";
let server: MockServer | undefined;
let directory: string | undefined;

async function run(...args: string[]) {
  const capture = createTestContext();
  const code = await runCli(server ? ["--server", server.url, ...args] : args, capture.context);
  return { code, stdout: capture.stdout(), stderr: capture.stderr() };
}

afterEach(async () => {
  await server?.close();
  server = undefined;
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});

it("passes a numeric fid to the app and returns its opaque sidebar link", async () => {
  server = await startMockServer({
    [endpoint]: { json: { ok: true, accountId, id, attachment, filename, path: "/downloads/" + filename } },
  });
  const result = await run("download", fid, "--account", accountId, "--json");
  expect(result.code).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({
    fid, attachment, filename, markdown: "[查看附件](/api/attachments/" + id + ")",
  });
  expect(JSON.parse(server.requestsFor(endpoint)[0].body.toString())).toEqual({ action: "download", accountId, fid });
});

it("creates --out as a directory, preserves extensions, and never sends a client path to the app", async () => {
  directory = mkdtempSync(join(tmpdir(), "weibo-cli-"));
  const out = join(directory, "下载 文件");
  server = await startMockServer({
    [endpoint]: { body: bytes, headers: { "content-type": "application/octet-stream",
      "x-weibo-attachment": encodeURIComponent(JSON.stringify(attachment)) } },
  });
  for (const name of [filename, "拾象 AI 重要信号 (1).pdf"]) {
    const result = await run("download", fid, "--out", out + "/");
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ fid, out: join(out, name), filename: name });
    expect(readFileSync(join(out, name))).toEqual(bytes);
  }
  expect(readdirSync(out)).toHaveLength(2);
  for (const req of server.requestsFor(endpoint)) {
    expect(JSON.parse(req.body.toString())).toEqual({ action: "export", fid });
  }
});

it.each(["../report.pdf", "NUL.txt", "C:other", "report.pdf:stream", "file.\u202Ecod.exe", "a\\b"])(
  "refuses an unsafe desktop response name %s before writing", async name => {
    directory = mkdtempSync(join(tmpdir(), "weibo-cli-"));
    server = await startMockServer({
      [endpoint]: { body: bytes, headers: { "content-type": "application/octet-stream",
        "x-weibo-attachment": encodeURIComponent(JSON.stringify({ ...attachment, filename: name })) } },
    });
    expect((await run("download", fid, "--out", directory)).code).toBe(1);
    expect(readdirSync(directory)).toEqual([]);
  },
);

it("fills attachment fields on messages and finds unnamed files by real filename across pages", async () => {
  server = await startMockServer({
    [messages]: req => req.query.maxMid === "0" ? { json: makeMessagesResponse([
      { ...file, id: "530", fids: ["901"], media_type: 1 },
      { ...file, id: "540", fids: ["902"], kind: "recalled" },
      { ...file, id: "550", fids: ["903"], filename: "word.docx", fileSize: 12 },
    ], { hasMore: true, nextCursor: "530" }) } : { json: makeMessagesResponse([
      { ...file, id: "501", time: file.time - 9 * 86400 }, file,
    ]) },
    [endpoint]: { json: { ok: true, accountId, attachment } },
  });
  const result = await run("files", "group:123", "--days", "7", "--search", "拾象 ai");
  expect(JSON.parse(result.stdout)).toMatchObject({
    accountId, pages: 2, count: 1, truncated: false, files: [{ messageId: file.id, attachment }],
  });
  expect(server.requestsFor(endpoint)).toHaveLength(1);
  expect(JSON.parse(server.requestsFor(endpoint)[0].body.toString())).toEqual({
    action: "inspect", key: "group:123", fid, messageId: file.id, accountId,
  });
  expect(server.requestsFor(messages)[1].query.accountId).toBe(accountId);
  const history = await run("messages", "group:123", "--before", "530");
  expect(JSON.parse(history.stdout).messages[1]).toMatchObject({ attachment, type: "file", imageUrl: null });
});

it("reports incomplete filename searches, pagination and expired file errors", async () => {
  server = await startMockServer({
    [messages]: { json: makeMessagesResponse([file], { hasMore: true, nextCursor: "520" }) },
    [endpoint]: { status: 410, json: { error: { code: "FILE_EXPIRED", message: "expired" } } },
  });
  const result = await run("files", "group:123", "--search", ".pdf", "--max-pages", "1");
  expect(JSON.parse(result.stdout)).toMatchObject({ truncated: true, count: 0, nextCursor: "520",
    unresolved: [{ fid, messageId: "520", error: "FILE_EXPIRED" }] });
  expect((await run("download", fid)).stderr).toContain("FILE_EXPIRED");
});

it("does not combine results across accounts", async () => {
  server = await startMockServer({
    [messages]: (_, index) => ({ json: makeMessagesResponse([], {
      accountId: index === 0 ? accountId : "uid:99", hasMore: true, nextCursor: "512",
    }) }),
  });
  const result = await run("files", "group:123");
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("ACCOUNT_MISMATCH");
});

it.each([
  ["download", "https://example.com/file"], ["download", "123", "--out", ""], ["files", "group:1", "--days", "0"],
  ["files", "group:2", "--search", " "], ["files", "group:3", "--account", "123"],
])("rejects invalid parameters before discovery (%s)", async (...args) => {
  expect((await run(...args)).code).toBe(2);
});
