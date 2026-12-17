import { describe, expect, it, vi } from "vitest";
import { getQuoteLayers, groupReplyDivider, MAX_QUOTE_DEPTH, quoteChain, splitGroupReply, supplementQuote } from "@/domain/im/message-quote";
import type { MessageQuote } from "@/types/im";
import { normalizeMessage, type RawWeiboMsg } from "@/server/weibo/normalize";
import { sendMessage } from "@/server/weibo/service";

describe("quoted messages", () => {
  it("sends group replies as native references with the unmodified reply body", async () => {
    const post = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ mid: 13, gid: 1 }));
    try {
      await sendMessage("test-session", "group:1", "reply", undefined, "12");
      const form = post.mock.calls[0][1]?.body as URLSearchParams;
      expect(form.get("source_mid")).toBe("12");
      expect(form.get("content")).toBe("reply");
      expect(JSON.parse(form.get("annotations")!)).toMatchObject({ source_msg_id: "12" });
    } finally { post.mockRestore(); }
  });

  it("reads the native group reference even with a conflicting web annotation", () => {
    const raw = { text: "「same」\n- - - - - - - - - - - - - - -\nreply",
      group_chat_xinfo: { source_mid: "9007199254740993" }, annotations: { source_msg_id: "6" } };
    expect(normalizeMessage(raw)).toMatchObject({ text: "reply", quote: { id: "9007199254740993", text: "same" } });
    expect(normalizeMessage({ ...raw, group_chat_xinfo: { source_mid: 0 } }).quote?.id).toBe("6");
  });

  it("separates the native DM source from the reply and keeps exact string IDs", () => {
    const original = { id: "9007199254740993", sender_screen_name: "Alex", text: "Original" };
    const reply = normalizeMessage({ id: "41", text: "Reply", source_msg_id: original.id, source_msg: original });
    expect(reply.text).toBe("Reply");
    expect(reply.quote).toEqual({ id: original.id, sender: "Alex", text: "Original" });
  });

  it("reads both mobile and web group excerpts, including replies to a reply", () => {
    const mobile = "「original」\n- - - - - - - - - - - - - - -\n@Alex reply";
    expect(normalizeMessage({ gid: "1", content: mobile }).quote).toEqual({ sender: "", text: "original" });
    const quote = { id: "7", text: "@Alex reply", sender: "Alex" };
    const wire = "「@Alex:" + mobile + "」\n- - - - - - - - - - - - - - -\nnext";
    expect(normalizeMessage({ gid: "1", content: wire, annotations: { source_msg_id: "7" } })).toMatchObject({ quote, content: "next" });
    expect(splitGroupReply("ordinary 「quoted」 text")).toBeUndefined();
  });

  it("keeps the outer label separate from nested labels and arbitrary mentions", () => {
    const divider = "」\n- - - - - - - - - - - - - - -\n";
    const parent = "「@Lee: earlier" + divider + "@Sam answer";
    const reply = "「@Alex： " + parent + divider + "@Kim: thanks";
    expect(splitGroupReply(reply)).toEqual({
      quote: { sender: "Alex", text: "@Sam answer" },
      bodies: [parent, " " + parent],
      reply: "@Kim: thanks",
    });
    expect(splitGroupReply("「@Alex question: 1" + divider + "@Kim: thanks")?.quote)
      .toEqual({ sender: "", text: "@Alex question: 1" });
  });

  it("keeps each web excerpt separate, including multiline text and unsigned mobile replies", () => {
    const first = "「@甲： 第一句\n第二句" + groupReplyDivider + "中间回复";
    const second = "「" + first + groupReplyDivider + "@甲 新回复";
    const content = "「@丙:" + second + groupReplyDivider + "当前内容";
    const message = normalizeMessage({ content, group_chat_xinfo: { source_mid: "4" } });
    expect(message.content).toBe("当前内容");
    expect(message.quote).toEqual({
      id: "4", sender: "丙", text: "@甲 新回复",
      parent: { sender: "", text: "中间回复", parent: { sender: "甲", text: "第一句\n第二句" } },
    });
  });

  it("preserves native parents with exact IDs and media labels", () => {
    const original = { mid: "9007199254740993", sender_screen_name: "甲", media_type: 1 };
    const middle = { id: "12", sender_screen_name: "乙", media_type: 5, source_msg: original };
    const latest = { id: "13", text: "我收到了", source_msg: middle };
    const message = normalizeMessage({ text: "好", source_msg: latest });
    expect(message.quote).toEqual({
      id: "13", text: "我收到了", sender: "",
      parent: { id: "12", sender: "乙", text: "[文件]",
        parent: { id: "9007199254740993", sender: "甲", text: "[图片]" } },
    });
  });

  it("does not substitute a shared post author's name for a quoted link", () => {
    const url = "https://t.cn/abc";
    const source_msg = { id: "5", text: url, url_objects: [{ url_ori: url, status: { user: { screen_name: "作者名" } } }] };
    expect(normalizeMessage({ source_msg }).quote?.text).toBe("[分享微博]");
    expect(normalizeMessage({ source_msg: { ...source_msg, text: "我的评论 " + url } }).quote?.text)
      .toBe("我的评论 " + url);
  });

  it("combines compatible web and native chains without joining conflicting excerpts", () => {
    const first = "「@甲: 会议室" + groupReplyDivider + "二楼";
    const text = "「@乙: " + first + groupReplyDivider + "谢谢";
    const source = { id: "2", text: "二楼", source_msg_id: "1" };
    expect(normalizeMessage({ text, source_msg: source })).toMatchObject({
      text: "谢谢", quote: { id: "2", sender: "乙", text: "二楼",
        parent: { id: "1", text: "会议室", sender: "甲" } },
    });
    expect(normalizeMessage({ text, source_msg: { id: "2" } }).quote?.parent?.text).toBe("会议室");
    expect(normalizeMessage({ text, source_msg: { id: "2", text: "其他" } }).quote)
      .toEqual({ id: "2", text: "其他", sender: "" });
  });

  it("distinguishes ID-only references, conflicting source IDs and the literal words 原消息", () => {
    for (const source_msg of [undefined, { id: "9" }, { id: "8", text: "不相关" }]) {
      expect(normalizeMessage({ source_msg, source_msg_id: "9" }).quote)
        .toEqual({ id: "9", sender: "", text: "原消息", placeholder: true });
    }
    expect(normalizeMessage({ source_msg: { id: "9", text: "原消息" } }).quote)
      .toEqual({ id: "9", sender: "", text: "原消息" });
  });

  it("does not repeat recalled body text or its ancestors", () => {
    const source = { id: 2, text: "不显示", recall_status: 1, source_msg_id: "1" };
    expect(normalizeMessage({ source_msg: source }).quote)
      .toEqual({ id: "2", sender: "", text: "[消息已撤回]" });
    expect(normalizeMessage({ source_msg: source, recall_status: 1 }).quote).toBeUndefined();
  });

  it("stops at repeated objects, repeated IDs and the shared preview depth", () => {
    const cyclic: RawWeiboMsg = { text: "自身" };
    cyclic.source_msg = cyclic;
    expect(normalizeMessage(cyclic).quote).toBeUndefined();
    expect(normalizeMessage({ id: 2, source_msg: { id: 1, text: "引用", source_msg_id: "2" } }).quote)
      .toEqual({ id: "1", text: "引用", sender: "" });
    let native: RawWeiboMsg = { text: "开始" };
    let wire = "开始";
    for (let id = 1; id <= MAX_QUOTE_DEPTH + 2; id++) {
      native = { id, text: String(id), source_msg: native };
      wire = "「" + wire + groupReplyDivider + String(id);
    }
    for (const raw of [native, { text: wire }]) {
      const layers = [];
      for (let quote = normalizeMessage(raw).quote; quote; quote = quote.parent) layers.push(quote.text);
      expect(layers).toHaveLength(MAX_QUOTE_DEPTH);
      expect(layers.at(-1)).toBe("2");
    }
    expect(quoteChain(wire)).toEqual([]);
  });

  it("traverses only distinct layers and never changes the original snapshot", () => {
    const first: MessageQuote = { id: "3", sender: "", text: "三" };
    const older: MessageQuote = { id: "2", sender: "", text: "二" };
    const withParent = supplementQuote(first, { ...first, sender: "甲", parent: older });
    expect(first).toEqual({ id: "3", sender: "", text: "三" });
    expect(supplementQuote(first, older)).toBe(first);
    expect(getQuoteLayers(withParent)).toEqual([withParent, older]);
    older.parent = first;
    expect(getQuoteLayers(withParent)).toHaveLength(2);
    const loop: MessageQuote = { sender: "", text: "自引用" };
    loop.parent = loop;
    expect(getQuoteLayers(loop)).toHaveLength(1);
    expect(getQuoteLayers()).toEqual([]);
  });
});
