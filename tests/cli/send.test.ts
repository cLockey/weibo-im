import { closeSync, ftruncateSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "@/cli/run";
import { EXIT_REQUEST_FAILED, EXIT_SUCCESS, EXIT_USAGE } from "@/cli/errors";
import { createTestContext, makeContactsResponse, startMockServer, type MockServer } from "./helpers";

describe("weibo-im send", () => {
  let server: MockServer | null = null;
  let directory = "";

  afterEach(async () => {
    if (server) await server.close();
    server = null;
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  it("submits one ordered request and prints JSON for a partial stop", async () => {
    directory = mkdtempSync(join(tmpdir(), "weibo-cli-send-"));
    const image = join(directory, "a.png");
    const file = join(directory, "b.txt");
    const later = join(directory, "c.png");
    writeFileSync(image, Buffer.from([1, 2, 3, 4]));
    writeFileSync(file, Buffer.from("log"));
    writeFileSync(later, Buffer.from([9]));
    server = await startMockServer({
      "/api/weibo/contacts": { json: makeContactsResponse([]) },
      "/api/weibo/send-batch": (_request, callIndex) => {
        expect(callIndex).toBe(0);
        return {
          json: {
            ok: false,
            accountId: "uid:9001",
            conversationKey: "group:456",
            items: [
              { index: 0, kind: "text", status: "accepted" },
              { index: 1, kind: "image", status: "accepted" },
              { index: 2, kind: "file", status: "unknown", error: "dropped" },
              { index: 3, kind: "image", status: "not_attempted" },
            ],
          },
        };
      },
    });
    const captured = createTestContext();
    const code = await runCli([
      "send", "--server", server.url, "--key", "group:456", "--text", "请看截图和日志",
      "--image", image, "--file", file, "--image", later,
    ], captured.context);
    expect(code).toBe(EXIT_REQUEST_FAILED);
    const report = JSON.parse(captured.stdout());
    expect(report.items.map((item: { status: string }) => item.status)).toEqual([
      "accepted", "accepted", "unknown", "not_attempted",
    ]);
    expect(captured.stderr()).toContain("dropped");
    const posts = server.requests.filter((request) => request.pathname === "/api/weibo/send-batch");
    expect(posts).toHaveLength(1);
    const body = posts[0]!.body.toString("utf8");
    expect(body.indexOf("filename=\"a.png\"")).toBeLessThan(body.indexOf("filename=\"b.txt\""));
    expect(body.indexOf("filename=\"b.txt\"")).toBeLessThan(body.indexOf("filename=\"c.png\""));
    expect(body).toContain("请看截图和日志");
    expect(posts[0]!.body.includes(Buffer.from([1, 2, 3, 4]))).toBe(true);
    expect(posts[0]!.body.includes(Buffer.from("log"))).toBe(true);
  });

  it("rejects bad arguments before contacting the app", async () => {
    const captured = createTestContext();
    expect(await runCli(["send", "--key", "channel:1", "--text", "nope"], captured.context)).toBe(EXIT_USAGE);
    expect(captured.stdout()).toBe("");
  });

  it("returns 0 only when every item is accepted", async () => {
    server = await startMockServer({
      "/api/weibo/send-batch": {
        json: {
          ok: true,
          accountId: "uid:7",
          conversationKey: "dm:123",
          items: [{ index: 0, kind: "text", status: "accepted" }],
        },
      },
    });
    const captured = createTestContext();
    const code = await runCli([
      "send", "--server", server.url, "--account", "uid:7", "--key", "dm:123", "--text", "收到 [微笑]",
    ], captured.context);
    expect(code).toBe(EXIT_SUCCESS);
    expect(server.requests.some((request) => request.pathname === "/api/weibo/contacts")).toBe(false);
  });

  it("rejects an oversized image or attachment before any request", async () => {
    directory = mkdtempSync(join(tmpdir(), "weibo-cli-limit-"));
    const image = join(directory, "big.png");
    const attachment = join(directory, "big.bin");
    const later = join(directory, "later.txt");
    writeFileSync(later, Buffer.from("should-not-send"));
    for (const [path, size] of [
      [image, 25 * 1024 * 1024 + 1],
      [attachment, 100 * 1024 * 1024 + 1],
    ] as const) {
      const fd = openSync(path, "w");
      ftruncateSync(fd, size);
      closeSync(fd);
    }
    server = await startMockServer({
      "/api/weibo/send-batch": () => {
        throw new Error("oversize input must not reach the app");
      },
    });
    const imageRun = createTestContext();
    expect(await runCli([
      "send", "--server", server.url, "--key", "dm:123", "--text", "先看图",
      "--image", image, "--file", later,
    ], imageRun.context)).toBe(EXIT_USAGE);
    expect(imageRun.stderr()).toContain("big.png exceeds 25 MB");
    expect(server.requests).toHaveLength(0);

    const fileRun = createTestContext();
    expect(await runCli([
      "send", "--server", server.url, "--key", "dm:123", "--text", "先看附件",
      "--file", attachment, "--image", later,
    ], fileRun.context)).toBe(EXIT_USAGE);
    expect(fileRun.stderr()).toContain("big.bin exceeds 100 MB");
    expect(server.requests).toHaveLength(0);
  });
});
