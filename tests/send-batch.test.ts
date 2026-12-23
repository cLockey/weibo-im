import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as postBatch } from "@/app/api/weibo/send-batch/route";
import { POST as postOne } from "@/app/api/weibo/send/route";
import {
  applyMentionOnce,
  transportReceiptUnclear,
  groupMentionPrefix,
  planSend,
  runSendPlan,
  SendValidationError,
  UnconfirmedSendError,
} from "@/domain/im/send-batch";
import { settleBackfillsForTests } from "@/server/im/read-through";
import { resetStoreForTests } from "@/server/store/db";
import { upsertMessages } from "@/server/store/messages";

const session = { accountId: "uid:19", ownUserId: "19", cookie: "fictional" };
let directory: string;
const calls: { url: string; body: string }[] = [];

function storeQuote(name: string, fromUid: string) {
  upsertMessages(session.accountId, "group:30", [{
    messageId: "20",
    ord: BigInt(20),
    time: 1,
    rawJson: JSON.stringify({ id: "20", content: "原话", from_uid: fromUid, sender_screen_name: name }),
    isRecalled: false,
    bodyText: "原话",
    imageUrl: null,
  }], 1, false);
}

function stubUpstream(script: (url: string, index: number) => Response | Promise<Response>) {
  calls.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => {
    const target = String(url);
    let body = "";
    if (init?.body instanceof URLSearchParams) body = init.body.toString();
    else if (typeof init?.body === "string") body = init.body;
    else if (init?.body instanceof FormData) body = [...init.body.keys()].join(",");
    calls.push({ url: target, body });
    return script(target, calls.length);
  }));
}

function confirmed(kind: "group" | "dm", id: string) {
  return Response.json(kind === "group"
    ? { mid: id, gid: 30, result: true }
    : { id, recipient_id: 123, result: true });
}

function simulatedUpstream(url: string, messageId: string) {
  if (url.includes("fileplatform/init")) return Response.json({ fileToken: "tok", length: 1024 });
  if (url.includes("uploadx")) return Response.json({ fid: "fid-1" });
  if (url.includes("groupchat")) return confirmed("group", messageId);
  if (url.includes("direct_messages")) return confirmed("dm", messageId);
  return Response.json({});
}

function batch(body: FormData | Record<string, unknown>) {
  const json = body instanceof FormData ? undefined : JSON.stringify(body);
  return postBatch(new NextRequest("http://localhost/api/weibo/send-batch", {
    method: "POST",
    headers: body instanceof FormData
      ? { origin: "http://localhost", host: "localhost" }
      : { origin: "http://localhost", host: "localhost", "content-type": "application/json" },
    body: body instanceof FormData ? body : json,
  }));
}

describe("shared send plan", () => {
  it("keeps text, then files, in the order they were added", () => {
    const plan = planSend({
      conversationKey: "group:456",
      text: "请看截图和日志\n下一行 [微笑]",
      attachments: [
        { kind: "image", name: "a.png", size: 4, type: "image/png" },
        { kind: "file", name: "a.png", size: 4, type: "image/png" },
        { kind: "image", name: "c.png", size: 4, type: "image/png" },
      ],
    });
    expect(plan.items.map((item) => item.kind)).toEqual(["text", "image", "file", "image"]);
    expect(plan.items[0]).toMatchObject({ text: "请看截图和日志\n下一行 [微笑]" });
    expect(plan.items[2]).toMatchObject({ text: "a.png" });
    expect(plan.items[1]).toMatchObject({ text: "分享图片" });
  });

  it("rejects blank text, empty files, oversize images and quotes from nowhere", () => {
    expect(() => planSend({ conversationKey: "dm:1", text: " \n\t ", attachments: [] })).toThrow(SendValidationError);
    expect(() => planSend({
      conversationKey: "dm:1",
      text: "@小明 ",
      replyTo: "9",
      mentionPrefix: "@小明 ",
      attachments: [{ kind: "file", name: "b.txt", size: 1 }],
    })).toThrow(/引用回复/);
    expect(() => planSend({
      conversationKey: "dm:1",
      text: "",
      attachments: [{ kind: "image", name: "empty.png", size: 0 }],
    })).toThrow(/空文件/);
    expect(() => planSend({
      conversationKey: "dm:1",
      text: "",
      attachments: [{ kind: "image", name: "big.png", size: 25 * 1024 * 1024 + 1 }],
    })).toThrow(/超过/);
  });

  it("does not treat a business rejection code as an unclear receipt", () => {
    expect(transportReceiptUnclear({ code: "20101", message: "Weibo rejected the operation" })).toBe(false);
    expect(transportReceiptUnclear({ code: "UPSTREAM_ERROR", message: "Weibo rejected the operation" })).toBe(false);
    expect(transportReceiptUnclear({ code: "INVALID_PARAMS", message: "原消息已撤回或不在当前会话" })).toBe(false);
    expect(transportReceiptUnclear({ code: "UPSTREAM_UNCONFIRMED", message: "socket hang up" })).toBe(true);
    expect(transportReceiptUnclear({ code: "UPSTREAM_TIMEOUT", message: "Upstream request timed out" })).toBe(true);
    expect(transportReceiptUnclear({ name: "TypeError", message: "Failed to fetch" })).toBe(true);
  });

  it("adds one group mention and does not add it again after an edit", () => {
    expect(groupMentionPrefix({ conversationKey: "group:1", isSelf: false, senderName: "小明" })).toBe("@小明 ");
    expect(groupMentionPrefix({ conversationKey: "group:1", isSelf: true, senderName: "小明" })).toBe("");
    expect(groupMentionPrefix({ conversationKey: "dm:1", isSelf: false, senderName: "小明" })).toBe("");
    expect(groupMentionPrefix({ conversationKey: "group:1", isSelf: false, senderName: " " })).toBe("");
    expect(applyMentionOnce("问题", "@小明 ")).toBe("@小明 问题");
    expect(applyMentionOnce("@小明 问题", "@小明 ")).toBe("@小明 问题");
    expect(applyMentionOnce("改过的正文", "@小明 ", true)).toBe("改过的正文");
  });

  it("stops on failure or an unclear receipt and does not retry accepted items", async () => {
    const plan = planSend({
      conversationKey: "dm:1",
      text: "正文",
      attachments: [
        { kind: "image", name: "a.png", size: 1 },
        { kind: "file", name: "b.txt", size: 1 },
        { kind: "image", name: "c.png", size: 1 },
      ],
    });
    const attempted: string[] = [];
    const failed = await runSendPlan(plan, async (item) => {
      attempted.push(item.kind);
      if (item.kind === "file") throw new Error("offline");
    });
    expect(attempted).toEqual(["text", "image", "file"]);
    expect(failed.items.map((item) => item.status)).toEqual(["accepted", "accepted", "failed", "not_attempted"]);
    const unclear = await runSendPlan(plan, async (item) => {
      if (item.kind === "file") throw new UnconfirmedSendError("dropped");
    });
    expect(unclear.ok).toBe(false);
    expect(unclear.items.map((item) => item.status)).toEqual(["accepted", "accepted", "unknown", "not_attempted"]);
  });
});

describe("send batch against a simulated upstream", () => {
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "weibo-send-batch-"));
    vi.stubEnv("WEIBO_IM_DB", join(directory, "store.sqlite"));
    vi.stubEnv("WEIBO_ACCOUNT_ID", session.ownUserId);
    vi.stubEnv("WEIBO_COOKIE", session.cookie);
    resetStoreForTests();
    storeQuote("小明", "8");
  });

  afterEach(async () => {
    await settleBackfillsForTests();
    vi.unstubAllGlobals();
    // Reset reopens the configured database. Release the file before removing it on Windows.
    vi.stubEnv("WEIBO_IM_DB", ":memory:");
    resetStoreForTests();
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  });

  it("sends a direct message and a group with the same text, quote and file bytes", async () => {
    stubUpstream((url) => simulatedUpstream(url, "50"));
    const dm = await batch({ accountId: session.accountId, conversationKey: "dm:123", text: "收到 [微笑]" });
    expect(await dm.json()).toMatchObject({
      ok: true,
      accountId: session.accountId,
      conversationKey: "dm:123",
      items: [{ index: 0, kind: "text", status: "accepted" }],
    });
    expect(calls[0]?.url).toContain("direct_messages/new.json");
    expect(calls[0]?.body).toContain("text=%E6%94%B6%E5%88%B0+%5B%E5%BE%AE%E7%AC%91%5D");

    calls.length = 0;
    const form = new FormData();
    form.set("accountId", session.accountId);
    form.set("conversationKey", "group:30");
    form.set("text", "请看");
    form.set("replyTo", "20");
    form.append("image", new File([Uint8Array.from([1, 2, 3])], "a.png", { type: "image/png" }));
    form.append("file", new File([Uint8Array.from([1, 2, 3])], "a.png", { type: "image/png" }));
    const group = await batch(form);
    expect((await group.json()).items).toEqual([
      { index: 0, kind: "text", status: "accepted" },
      { index: 1, kind: "image", status: "accepted" },
      { index: 2, kind: "file", status: "accepted" },
    ]);
    const paths = calls.map((call) => call.url);
    expect(paths[0]).toContain("send_message.json");
    expect(paths[1]).toContain("uploadx.json");
    expect(paths[2]).toContain("send_message.json");
    expect(paths[3]).toContain("fileplatform/init.json");
    expect(paths[4]).toContain("uploadx.json");
    expect(paths[5]).toContain("send_message.json");
    expect(calls[0]?.body).toContain("%40%E5%B0%8F%E6%98%8E+%E8%AF%B7%E7%9C%8B");
    expect(calls[0]?.body).toContain("source_mid=20");
    expect(calls[2]?.body).toContain("media_type=1");
    expect(calls[5]?.body).toContain("media_type=5");
    expect(calls[2]?.body).not.toContain("source_mid");
    expect(calls[5]?.body).toContain("a.png");
  });

  it("does not prefix a self quote or a verbatim body", async () => {
    storeQuote("自己", session.ownUserId);
    stubUpstream((url) => simulatedUpstream(url, "51"));
    const self = await batch({
      accountId: session.accountId,
      conversationKey: "group:30",
      text: "自己的",
      replyTo: "20",
    });
    expect((await self.json()).ok).toBe(true);
    expect(calls[0]?.body).toContain(encodeURIComponent("自己的"));
    expect(calls[0]?.body).not.toContain(encodeURIComponent("@自己"));

    calls.length = 0;
    storeQuote("小明", "8");
    const verbatim = await batch({
      accountId: session.accountId,
      conversationKey: "group:30",
      text: "照发",
      replyTo: "20",
      verbatim: true,
    });
    expect((await verbatim.json()).ok).toBe(true);
    expect(calls[0]?.body).toContain(encodeURIComponent("照发"));
    expect(calls[0]?.body).not.toContain(encodeURIComponent("@小明"));
  });

  it("stops after an unclear receipt and does not send the next file", async () => {
    stubUpstream((url) => {
      if (url.includes("uploadx")) return Response.json({});
      return simulatedUpstream(url, "60");
    });
    const form = new FormData();
    form.set("accountId", session.accountId);
    form.set("conversationKey", "group:30");
    form.set("text", "先发");
    form.append("file", new File([Uint8Array.from([9])], "b.txt"));
    form.append("image", new File([Uint8Array.from([8])], "c.png", { type: "image/png" }));
    const response = await batch(form);
    const report = await response.json();
    expect(report.ok).toBe(false);
    expect(report.items.map((item: { status: string }) => item.status)).toEqual([
      "accepted",
      "unknown",
      "not_attempted",
    ]);
    expect(calls.filter((call) => call.url.includes("send_message")).length).toBe(1);
    expect(calls.filter((call) => call.url.includes("uploadx")).length).toBe(1);
    expect(calls.some((call) => call.url.includes("c.png") || call.body.includes("c.png"))).toBe(false);
  });

  it("keeps the single-message route on the same delivery path", async () => {
    stubUpstream((url) => simulatedUpstream(url, "70"));
    const response = await postOne(new NextRequest("http://localhost/api/weibo/send", {
      method: "POST",
      headers: { origin: "http://localhost", host: "localhost", "content-type": "application/json" },
      body: JSON.stringify({ accountId: session.accountId, conversationKey: "dm:123", text: "单独" }),
    }));
    expect(await response.json()).toMatchObject({ ok: true, conversationKey: "dm:123" });
    expect(calls).toHaveLength(1);
  });

  it("rejects a missing direct-message quote before any upstream call", async () => {
    stubUpstream((url) => simulatedUpstream(url, "81"));
    const response = await batch({
      accountId: session.accountId,
      conversationKey: "dm:123",
      text: "找不到原消息",
      replyTo: "404",
    });
    expect(response.status).toBe(200);
    expect((await response.json()).items.map((item: { status: string }) => item.status)).toEqual(["failed"]);
    expect(calls).toHaveLength(0);
  });

  it("rejects a switched account before any upstream call", async () => {
    stubUpstream((url) => simulatedUpstream(url, "80"));
    const response = await batch({ accountId: "uid:999", conversationKey: "dm:123", text: "不该发出" });
    expect(response.status).toBe(409);
    expect(calls).toHaveLength(0);
  });
});
