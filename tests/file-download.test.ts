import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { brotliCompressSync, deflateRawSync, deflateSync, gzipSync } from "node:zlib";
import { NextRequest } from "next/server";
import { GET as metadataRoute, POST as saveRoute } from "@/app/api/file/route";
import {
  fileManagerCommand,
  revealRecordedAttachment,
  runFileManager,
} from "@/server/file-download/download-records";
import { MAX_FILE_BYTES, safeFilename } from "@/server/file-download/service";
import { decodeAttachment } from "@/server/file-download/raw-response";
import { validateFileRedirectUrl, validateFileUrl } from "@/server/file-download/validator";
import { getDownloadedFile, resetStoreForTests } from "@/server/store";

const { requestMock } = vi.hoisted(() => ({ requestMock: vi.fn() }));
vi.mock("@/server/file-download/raw-response", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/file-download/raw-response")>(),
  async requestAttachment(target: { url: URL }, options: object) {
    const response: Response = await requestMock(target.url, options);
    const body = response.body ? Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>) : Readable.from([]);
    return Object.assign(body, {
      statusCode: response.status, headers: Object.fromEntries(response.headers), complete: true,
    });
  },
}));

const attachment = "https://upload.api.weibo.com/2/mss/msget?fid=known_file_42&source=209678993";
const temporaryDirectories: string[] = [];

function temporaryDownloadDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "weibo-im-file-test-"));
  temporaryDirectories.push(directory);
  vi.stubEnv("WEIBO_IM_DOWNLOAD_DIR", directory);
  return directory;
}

function saveRequest({
  host = "localhost",
  origin = "http://localhost",
  requestUrl = "http://localhost/api/file",
  action = "download",
  messageId = "9201",
  url = attachment,
}: {
  host?: string;
  origin?: string | null;
  requestUrl?: string;
  action?: string;
  messageId?: string;
  url?: string;
} = {}): NextRequest {
  const headers: Record<string, string> = { "Content-Type": "application/json", Host: host };
  if (origin !== null) headers.Origin = origin;
  return new NextRequest(requestUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({ action, messageId, url }),
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  resetStoreForTests();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
  requestMock.mockReset();
  vi.restoreAllMocks();
});

describe("file attachment download boundary", () => {
  it("accepts only the authenticated attachment endpoint and its public Sina CDN redirect", () => {
    expect(validateFileUrl(attachment).category).toBe("authenticated-file");
    expect(validateFileRedirectUrl("https://wx3.sinaimg.cn/large/archive.rar").category).toBe("public-file");
    expect(() => validateFileUrl("https://wx3.sinaimg.cn/large/archive.rar")).toThrow();
    expect(() => validateFileRedirectUrl("https://evil.example/archive.rar")).toThrow();
    expect(() => validateFileUrl("https://upload.api.weibo.com:8443/2/mss/msget?fid=x")).toThrow();
  });

  it("reads the trusted upstream filename and size while dropping the cookie at the CDN", async () => {
    vi.stubEnv("WEIBO_COOKIE", "SUB=synthetic-download-cookie");
    requestMock
      .mockResolvedValueOnce(new Response(null, {
        status: 302,
        headers: {
          location: "https://wx3.sinaimg.cn/large/report.docx",
          "content-disposition": "attachment; filename*=UTF-8''%E4%B9%9D%E6%9C%88%E6%93%8D%E4%BD%9C%E5%BF%83%E5%BE%97.docx",
        },
      }))
      .mockResolvedValueOnce(new Response("metadata body is cancelled", {
        headers: {
          "content-length": "446669",
          "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        },
      }));

    const response = await metadataRoute(new NextRequest("http://localhost/api/file?url=" + encodeURIComponent(attachment)));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      file: { byteLength: 446669, filename: "九月操作心得.docx" },
    });
    expect(requestMock.mock.calls[0][1].headers.Cookie).toBe("SUB=synthetic-download-cookie");
    expect(requestMock.mock.calls[1][1].headers.Cookie).toBeUndefined();
  });

  it("reports success only after bytes exist in Downloads and never overwrites a same-name file", async () => {
    vi.stubEnv("WEIBO_COOKIE", "SUB=synthetic-download-cookie");
    const directory = temporaryDownloadDirectory();
    const upstream = () => new Response("real file bytes", {
      headers: {
        "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "content-disposition": "attachment; filename*=UTF-8''%E4%B9%9D%E6%9C%88%E6%93%8D%E4%BD%9C%E5%BF%83%E5%BE%97.docx",
      },
    });
    requestMock
      .mockResolvedValueOnce(upstream())
      .mockResolvedValueOnce(upstream());

    // Packaged Next may synthesize nextUrl from an internal localhost base while the real request
    // authority and WebView Origin are both the desktop address. This exact shape failed natively.
    const packagedRequest = (messageId: string) => saveRequest({
      host: "127.0.0.1:43183",
      origin: "http://127.0.0.1:43183",
      requestUrl: "http://localhost:3000/api/file",
      messageId,
    });
    const first = await saveRoute(packagedRequest("9201"));
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({
      ok: true,
      file: { byteLength: 15, filename: "九月操作心得.docx" },
      download: { status: "saved" },
    });
    expect(readFileSync(path.join(directory, "九月操作心得.docx"), "utf8")).toBe("real file bytes");

    const second = await saveRoute(packagedRequest("9202"));
    expect(await second.json()).toMatchObject({
      ok: true,
      file: { byteLength: 15, filename: "九月操作心得 (1).docx" },
      download: { status: "saved" },
    });
    expect(readdirSync(directory).sort()).toEqual(["九月操作心得 (1).docx", "九月操作心得.docx"]);
  });

  it.each([
    ["north.txt", "application/octet-stream", 65536],
    ["sea.mp4", "video/mp4", 352676],
  ] as const)("rejects an unsolicited quarter of %s and retries the whole file", async (filename, type, size) => {
    vi.stubEnv("WEIBO_COOKIE", "SUB=synthetic-download-cookie");
    const directory = temporaryDownloadDirectory();
    const original = Buffer.alloc(size, "fixture");
    const part = original.subarray(0, size / 4);
    const headers = { "content-type": type, "content-disposition": "attachment; filename=" + filename };
    requestMock
      .mockResolvedValueOnce(new Response(null, {
        status: 302, headers: { location: "https://wx3.sinaimg.cn/large/" + filename },
      }))
      .mockResolvedValueOnce(new Response(part, {
        status: 206,
        headers: {
          ...headers,
          "content-length": String(part.length),
          "content-range": `bytes 0-${part.length - 1}/${size}`,
        },
      }))
      .mockResolvedValueOnce(new Response(original, { headers }));

    const failed = await saveRoute(saveRequest());
    expect(failed.status).toBe(502);
    expect((await failed.json()).error.code).toBe("PROTOCOL_ERROR");
    expect(readdirSync(directory)).toEqual([]);
    expect(getDownloadedFile("9201", attachment)).toBeNull();

    const retry = await saveRoute(saveRequest());
    expect(await retry.json()).toMatchObject({ download: { status: "saved" }, file: { byteLength: size } });
    expect(readFileSync(path.join(directory, filename)).equals(original)).toBe(true);
    expect(getDownloadedFile("9201", attachment)?.byteLength).toBe(size);
    expect(requestMock).toHaveBeenCalledTimes(3);
    for (const [, init] of requestMock.mock.calls) expect(new Headers(init.headers).has("range")).toBe(false);
  });

  it.each<[number, Record<string, string>]>([
    [206, {}],
    [206, { "content-range": "bytes 0-3/4" }],
    [200, { "content-range": "bytes 0-3/16" }],
    [200, { "content-range": "invalid" }],
    [200, { "content-range": "" }],
    [200, { "content-type": "multipart/byteranges; boundary=test" }],
    [200, { "content-length": "16" }],
    [200, { "content-length": "3" }],
    [200, { "content-length": "4e0" }],
    [200, { "content-length": String(MAX_FILE_BYTES + 1) }],
  ])("does not save a suspect HTTP %i body with headers %j", async (status, headers) => {
    vi.stubEnv("WEIBO_COOKIE", "SUB=synthetic-download-cookie");
    const directory = temporaryDownloadDirectory();
    requestMock.mockResolvedValue(new Response("part", { status, headers }));
    const result = await saveRoute(saveRequest());
    expect(result.status).toBe(502);
    expect(readdirSync(directory)).toEqual([]);
    expect(getDownloadedFile("9201", attachment)).toBeNull();
  });

  const original = Buffer.alloc(65536, "fixture");
  const gzip = gzipSync(original);
  const badChecksum = Buffer.from(gzip);
  badChecksum[badChecksum.length - 8] ^= 1;

  it("limits decoded bytes independently of the wire size", async () => {
    expect(gzip.length).toBeLessThan(original.length);
    await expect(decodeAttachment(gzip, "gzip", original.length - 1))
      .rejects.toMatchObject({ code: "ERR_BUFFER_TOO_LARGE" });
    expect((await decodeAttachment(gzip, "gzip", original.length)).equals(original)).toBe(true);
  });

  it.each([
    ["truncated", gzip.subarray(0, gzip.length / 2)],
    ["missing trailer", gzip.subarray(0, -8)],
    ["bad checksum", badChecksum],
  ] as const)("rejects gzip with %s even when the wire length matches, then retries", async (_, body) => {
    vi.stubEnv("WEIBO_COOKIE", "SUB=synthetic-download-cookie");
    const directory = temporaryDownloadDirectory();
    const encoded = (data: Uint8Array) => new Response(Buffer.from(data), {
      headers: { "content-encoding": "gzip", "content-length": String(data.length) },
    });
    requestMock.mockResolvedValueOnce(encoded(body)).mockResolvedValueOnce(encoded(gzip));
    expect((await saveRoute(saveRequest())).status).toBe(502);
    expect(readdirSync(directory)).toEqual([]);
    expect(getDownloadedFile("9201", attachment)).toBeNull();
    const retry = await saveRoute(saveRequest());
    const { file } = await retry.json();
    expect(file.byteLength).toBe(original.length);
    expect(readFileSync(path.join(directory, file.filename)).equals(original)).toBe(true);
    expect(requestMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["x-gzip", gzip],
    ["br", brotliCompressSync(original)],
    ["deflate", deflateSync(original)],
    ["deflate", deflateRawSync(original)],
    ["gzip, br", brotliCompressSync(gzip)],
  ] as const)("decodes %s before saving", async (encoding, body) => {
    vi.stubEnv("WEIBO_COOKIE", "SUB=synthetic-download-cookie");
    const directory = temporaryDownloadDirectory();
    requestMock.mockResolvedValueOnce(new Response(body, { headers: { "content-encoding": encoding } }));
    const { file } = await (await saveRoute(saveRequest())).json();
    expect(readFileSync(path.join(directory, file.filename)).equals(original)).toBe(true);
  });

  it("does not save bytes read before a stream error", async () => {
    vi.stubEnv("WEIBO_COOKIE", "SUB=synthetic-download-cookie");
    const directory = temporaryDownloadDirectory();
    const stream = new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(4)); },
      pull(controller) { controller.error(new Error("stream interrupted")); },
    });
    requestMock.mockResolvedValue(new Response(stream));
    expect((await saveRoute(saveRequest())).status).toBe(502);
    expect(readdirSync(directory)).toEqual([]);
    expect(getDownloadedFile("9201", attachment)).toBeNull();
  });

  it("coalesces duplicate clicks for one attachment before writing a second file", async () => {
    vi.stubEnv("WEIBO_COOKIE", "SUB=synthetic-download-cookie");
    const directory = temporaryDownloadDirectory();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    requestMock.mockImplementation(async () => {
      await gate;
      return new Response("one saved body", {
        headers: {
          "content-type": "application/octet-stream",
          "content-disposition": "attachment; filename=duplicate.bin",
        },
      });
    });

    const first = saveRoute(saveRequest());
    const second = saveRoute(saveRequest());
    release();
    const responses = await Promise.all([first, second]);
    const payloads = await Promise.all(responses.map((response) => response.clone().json()));

    expect(payloads).toEqual([
      expect.objectContaining({ ok: true }),
      expect.objectContaining({ ok: true }),
    ]);
    expect(requestMock).toHaveBeenCalledTimes(1);
    expect(readdirSync(directory)).toEqual(["duplicate.bin"]);
    expect(await responses[0].json()).toEqual(await responses[1].json());
  });

  it("restores the real collision path after restart, then forgets a moved file", async () => {
    vi.stubEnv("WEIBO_COOKIE", "SUB=synthetic-download-cookie");
    const directory = temporaryDownloadDirectory();
    vi.stubEnv("WEIBO_IM_DB", path.join(directory, "records.sqlite"));
    resetStoreForTests();
    requestMock.mockResolvedValue(new Response("saved bytes", {
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition": "attachment; filename*=UTF-8''%E4%B8%AD%E6%96%87%20%E6%8A%A5%E5%91%8A%20%28%E6%9C%80%E7%BB%88%29%231.bin",
      },
    }));

    const saved = await saveRoute(saveRequest());
    expect((await saved.json()).file.filename).toBe("中文 报告 (最终)#1.bin");
    resetStoreForTests();

    const statusUrl = "http://localhost/api/file?statusOnly=1&messageId=9201&url=" +
      encodeURIComponent(attachment);
    const restored = await metadataRoute(new NextRequest(statusUrl));
    expect(await restored.json()).toMatchObject({
      ok: true,
      file: { filename: "中文 报告 (最终)#1.bin", byteLength: 11 },
      download: { status: "saved" },
    });

    renameSync(
      path.join(directory, "中文 报告 (最终)#1.bin"),
      path.join(directory, "moved.bin")
    );
    const stale = await metadataRoute(new NextRequest(statusUrl));
    expect(await stale.json()).toEqual({ ok: true, file: null, download: null });
  });

  it("uses fixed Finder and Explorer selection commands without a shell or client path", async () => {
    vi.stubEnv("WEIBO_COOKIE", "SUB=synthetic-download-cookie");
    const specialPath = "/Users/test/Downloads/中文 report & final (1).zip";
    expect(fileManagerCommand(specialPath, "darwin")).toEqual({
      command: "open",
      args: ["-R", specialPath],
    });
    expect(fileManagerCommand("C:\\Users\\test\\Downloads\\中文 report, & final (1).zip", "win32"))
      .toEqual({
        command: "explorer.exe",
        args: ["/select,C:\\Users\\test\\Downloads\\中文 report, & final (1).zip"],
      });

    const directory = temporaryDownloadDirectory();
    requestMock.mockResolvedValue(new Response("reveal bytes", {
      headers: {
        "content-type": "application/zip",
        "content-disposition": "attachment; filename=reveal.zip",
      },
    }));
    await saveRoute(saveRequest());
    const run = vi.fn().mockResolvedValue(undefined);
    await expect(revealRecordedAttachment(
      { messageId: "9201", attachmentUrl: attachment },
      { directory, platform: "win32", run }
    )).resolves.toMatchObject({ filename: "reveal.zip" });
    expect(run).toHaveBeenCalledWith(
      "explorer.exe",
      [`/select,${path.join(directory, "reveal.zip")}`]
    );
  });

  it("hands a long-lived Explorer process off within a bounded startup window", async () => {
    vi.useFakeTimers();
    class FakeChild extends EventEmitter {
      kill = vi.fn(() => true);
      unref = vi.fn();
    }
    const child = new FakeChild();
    const start = vi.fn(() => child);
    const outcome = runFileManager(
      "explorer.exe",
      ["/select,C:\\Users\\test\\Downloads\\中文 report, & final (1).zip"],
      { handoffMs: 50, start: start as never }
    );
    child.emit("spawn");
    await vi.advanceTimersByTimeAsync(50);

    await expect(outcome).resolves.toBeUndefined();
    expect(start).toHaveBeenCalledWith(
      "explorer.exe",
      ["/select,C:\\Users\\test\\Downloads\\中文 report, & final (1).zip"],
      { shell: false, stdio: "ignore", windowsHide: true }
    );
    expect(child.unref).toHaveBeenCalledOnce();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("invalidates a deletion that races the file-manager launch", async () => {
    vi.stubEnv("WEIBO_COOKIE", "SUB=synthetic-download-cookie");
    const directory = temporaryDownloadDirectory();
    requestMock.mockResolvedValue(new Response("race bytes", {
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition": "attachment; filename=race.bin",
      },
    }));
    await saveRoute(saveRequest());

    const reveal = revealRecordedAttachment(
      { messageId: "9201", attachmentUrl: attachment },
      {
        directory,
        platform: "darwin",
        run: async () => {
          renameSync(path.join(directory, "race.bin"), path.join(directory, "race-moved.bin"));
        },
      }
    );
    await expect(reveal).rejects.toMatchObject({ errorCode: "FILE_NOT_FOUND" });
  });

  it("gives callers an explicit error for expired links, unsafe redirects, and empty bodies", async () => {
    vi.stubEnv("WEIBO_COOKIE", "SUB=synthetic-download-cookie");
    requestMock.mockResolvedValue(new Response("expired", { status: 403 }));
    const expired = await metadataRoute(new NextRequest("http://localhost/api/file?url=" + encodeURIComponent(attachment)));
    expect(expired.status).toBe(502);
    expect((await expired.json()).error.code).toBe("UPSTREAM_ERROR");

    requestMock.mockResolvedValue(new Response(null, {
      status: 302, headers: { location: "https://attacker.example/file" },
    }));
    const redirect = await metadataRoute(new NextRequest("http://localhost/api/file?url=" + encodeURIComponent(attachment)));
    expect(redirect.status).toBe(502);
    expect((await redirect.json()).error.message).toContain("Redirect target");

    requestMock.mockResolvedValue(new Response("", { headers: { "content-type": "application/octet-stream" } }));
    temporaryDownloadDirectory();
    const empty = await saveRoute(saveRequest());
    expect(empty.status).toBe(502);
    expect((await empty.json()).error.code).toBe("PROTOCOL_ERROR");
  });

  it("rejects a cross-origin save before fetching or writing", async () => {
    const response = await saveRoute(saveRequest({ origin: "https://attacker.example" }));
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe("INVALID_PARAMS");
    expect(requestMock).not.toHaveBeenCalled();
  });

  it("rejects missing, wrong-port, and wrong-scheme origins before fetching", async () => {
    for (const request of [
      saveRequest({ origin: null }),
      saveRequest({ host: "127.0.0.1:43183", origin: "http://127.0.0.1:43184" }),
      saveRequest({ host: "127.0.0.1:43183", origin: "https://127.0.0.1:43183" }),
    ]) {
      const response = await saveRoute(request);
      expect(response.status).toBe(400);
      expect((await response.json()).error.code).toBe("INVALID_PARAMS");
    }
    expect(requestMock).not.toHaveBeenCalled();
  });

  it("never trusts a path or control character from Content-Disposition", () => {
    expect(safeFilename(
      "attachment; filename*=UTF-8''9%E6%9C%88%E6%93%8D%E4%BD%9C%E5%BF%83%E5%BE%97.docx",
      "fallback.docx"
    )).toBe("9月操作心得.docx");
    expect(safeFilename(
      'attachment; filename="9%E6%9C%88%E6%93%8D%E4%BD%9C%E5%BF%83%E5%BE%97.docx"',
      "fallback.docx"
    )).toBe("9月操作心得.docx");
    expect(safeFilename(
      "attachment; filename*=UTF-8''9%25E6%259C%2588%25E6%2593%258D%25E4%25BD%259C.docx",
      "fallback.docx"
    )).toBe("9月操作.docx");
    expect(safeFilename('attachment; filename="../../unsafe\\name.rar"', "fallback.rar")).toBe("....unsafename.rar");
    expect(safeFilename('attachment; filename="\r\nInjected: x"', "fallback.rar")).toBe("Injected: x");
    expect(safeFilename(null, "fallback.rar")).toBe("fallback.rar");
    expect(MAX_FILE_BYTES).toBeGreaterThan(10 * 1024 * 1024);
  });
});
