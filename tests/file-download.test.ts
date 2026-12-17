import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { GET as metadataRoute, POST as saveRoute } from "@/app/api/file/route";
import {
  fileManagerCommand,
  findValidDownload,
  revealRecordedAttachment,
  runFileManager,
} from "@/server/file-download/download-records";
import {
  downloadDirectoriesForLookup,
  downloadDirectory,
  MAX_FILE_BYTES,
  safeFilename,
} from "@/server/file-download/service";
import { validateFileRedirectUrl, validateFileUrl } from "@/server/file-download/validator";
import { resetStoreForTests, upsertDownloadedFile } from "@/server/store";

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
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("file attachment download boundary", () => {
  it("uses the desktop-known Downloads folder unless explicitly overridden", () => {
    vi.stubEnv("WEIBO_IM_DOWNLOAD_DIR", "");
    vi.stubEnv("WEIBO_DESKTOP_DOWNLOAD_DIR", "D:\\下载");
    expect(downloadDirectory()).toBe("D:\\下载");

    vi.stubEnv("WEIBO_IM_DOWNLOAD_DIR", "D:\\自定义附件");
    expect(downloadDirectory()).toBe("D:\\自定义附件");
  });

  it("keeps prior attachment downloads discoverable after Windows redirects Downloads", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "weibo-im-download-home-"));
    temporaryDirectories.push(home);
    const legacyDirectory = path.join(home, "Downloads");
    const desktopDirectory = path.join(home, "系统下载");
    mkdirSync(legacyDirectory);
    mkdirSync(desktopDirectory);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("WEIBO_IM_DOWNLOAD_DIR", "");
    vi.stubEnv("WEIBO_DESKTOP_DOWNLOAD_DIR", desktopDirectory);
    const filename = "previously-saved.pdf";
    const localPath = path.join(legacyDirectory, filename);
    const contents = "legacy attachment";
    writeFileSync(localPath, contents);
    upsertDownloadedFile({
      messageId: "9201",
      attachmentUrl: attachment,
      localPath,
      filename,
      byteLength: Buffer.byteLength(contents),
      contentType: "application/pdf",
      savedAt: Date.now(),
    });

    expect(downloadDirectoriesForLookup()).toEqual([desktopDirectory, legacyDirectory]);
    await expect(findValidDownload({ messageId: "9201", attachmentUrl: attachment }))
      .resolves.toMatchObject({ localPath, filename });
  });

  it("accepts only the authenticated attachment endpoint and its public Sina CDN redirect", () => {
    expect(validateFileUrl(attachment).category).toBe("authenticated-file");
    expect(validateFileRedirectUrl("https://wx3.sinaimg.cn/large/archive.rar").category).toBe("public-file");
    expect(() => validateFileUrl("https://wx3.sinaimg.cn/large/archive.rar")).toThrow();
    expect(() => validateFileRedirectUrl("https://evil.example/archive.rar")).toThrow();
    expect(() => validateFileUrl("https://upload.api.weibo.com:8443/2/mss/msget?fid=x")).toThrow();
  });

  it("reads the trusted upstream filename and size while dropping the cookie at the CDN", async () => {
    vi.stubEnv("WEIBO_COOKIE", "SUB=synthetic-download-cookie");
    const fetchMock = vi.fn()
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
    vi.stubGlobal("fetch", fetchMock);

    const response = await metadataRoute(new NextRequest("http://localhost/api/file?url=" + encodeURIComponent(attachment)));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      ok: true,
      file: { byteLength: 446669, filename: "九月操作心得.docx" },
    });
    expect(fetchMock.mock.calls[0][1].headers.Cookie).toBe("SUB=synthetic-download-cookie");
    expect(fetchMock.mock.calls[1][1].headers.Cookie).toBeUndefined();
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
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(upstream())
      .mockResolvedValueOnce(upstream()));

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

  it("coalesces duplicate clicks for one attachment before writing a second file", async () => {
    vi.stubEnv("WEIBO_COOKIE", "SUB=synthetic-download-cookie");
    const directory = temporaryDownloadDirectory();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fetchMock = vi.fn(async () => {
      await gate;
      return new Response("one saved body", {
        headers: {
          "content-type": "application/octet-stream",
          "content-disposition": "attachment; filename=duplicate.bin",
        },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const first = saveRoute(saveRequest());
    const second = saveRoute(saveRequest());
    release();
    const responses = await Promise.all([first, second]);
    const payloads = await Promise.all(responses.map((response) => response.clone().json()));

    expect(payloads).toEqual([
      expect.objectContaining({ ok: true }),
      expect.objectContaining({ ok: true }),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readdirSync(directory)).toEqual(["duplicate.bin"]);
    expect(await responses[0].json()).toEqual(await responses[1].json());
  });

  it("restores the real collision path after restart, then forgets a moved file", async () => {
    vi.stubEnv("WEIBO_COOKIE", "SUB=synthetic-download-cookie");
    const directory = temporaryDownloadDirectory();
    vi.stubEnv("WEIBO_IM_DB", path.join(directory, "records.sqlite"));
    resetStoreForTests();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("saved bytes", {
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition": "attachment; filename*=UTF-8''%E4%B8%AD%E6%96%87%20%E6%8A%A5%E5%91%8A%20%28%E6%9C%80%E7%BB%88%29%231.bin",
      },
    })));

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
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("reveal bytes", {
      headers: {
        "content-type": "application/zip",
        "content-disposition": "attachment; filename=reveal.zip",
      },
    })));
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

  it("accepts Explorer's non-zero exit after Windows has accepted the handoff", async () => {
    class FakeChild extends EventEmitter {
      kill = vi.fn(() => true);
      unref = vi.fn();
    }
    const child = new FakeChild();
    const outcome = runFileManager("explorer.exe", ["/select,C:\\Downloads\\file.pdf"], {
      platform: "win32",
      start: () => child,
    });
    child.emit("spawn");
    child.emit("exit", 1);

    await expect(outcome).resolves.toBeUndefined();
  });

  it("invalidates a deletion that races the file-manager launch", async () => {
    vi.stubEnv("WEIBO_COOKIE", "SUB=synthetic-download-cookie");
    const directory = temporaryDownloadDirectory();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("race bytes", {
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition": "attachment; filename=race.bin",
      },
    })));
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
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("expired", { status: 403 })));
    const expired = await metadataRoute(new NextRequest("http://localhost/api/file?url=" + encodeURIComponent(attachment)));
    expect(expired.status).toBe(502);
    expect((await expired.json()).error.code).toBe("UPSTREAM_ERROR");

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, {
      status: 302, headers: { location: "https://attacker.example/file" },
    })));
    const redirect = await metadataRoute(new NextRequest("http://localhost/api/file?url=" + encodeURIComponent(attachment)));
    expect(redirect.status).toBe(502);
    expect((await redirect.json()).error.message).toContain("Redirect target");

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("", { headers: { "content-type": "application/octet-stream" } })));
    temporaryDownloadDirectory();
    const empty = await saveRoute(saveRequest());
    expect(empty.status).toBe(502);
    expect((await empty.json()).error.code).toBe("PROTOCOL_ERROR");
  });

  it("rejects a cross-origin save before fetching or writing", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const response = await saveRoute(saveRequest({ origin: "https://attacker.example" }));
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe("INVALID_PARAMS");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects missing, wrong-port, and wrong-scheme origins before fetching", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    for (const request of [
      saveRequest({ origin: null }),
      saveRequest({ host: "127.0.0.1:43183", origin: "http://127.0.0.1:43184" }),
      saveRequest({ host: "127.0.0.1:43183", origin: "https://127.0.0.1:43183" }),
    ]) {
      const response = await saveRoute(request);
      expect(response.status).toBe(400);
      expect((await response.json()).error.code).toBe("INVALID_PARAMS");
    }
    expect(fetchMock).not.toHaveBeenCalled();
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
