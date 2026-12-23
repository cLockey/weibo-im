import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { projectMessage } from "@/cli/project";
import { parseMessageContent } from "@/domain/im/message-content";
import { resolveMessageImage, weiboFileUrl } from "@/domain/im/message";
import { normalizeMessage } from "@/server/weibo/normalize";
import { fetchRawMessages } from "@/server/weibo/service";
import { recoverBody } from "@/server/backup/snapshot";
import { cachedHistory, toUpsert } from "@/server/im/history";
import { settleBackfillsForTests } from "@/server/im/read-through";
import { resetStoreForTests, upsertMessages } from "@/server/store";

const picture = { id: "101", time: 10, sender_id: 21, recipient_id: 22, media_type: 1, att_ids: [1234567890123456], text: "分享图片" };
const file = { id: "102", time: 11, sender_id: 22, recipient_id: 21, media_type: 5, att_ids: ["9876543210123456789"], text: "sample.txt" };
const imageUrl = weiboFileUrl(picture.att_ids[0]);
const fileUrl = weiboFileUrl(file.att_ids[0]);

it("uses the same DM attachment for raw segments, gallery, file download and CLI JSON", () => {
  const image = normalizeMessage(picture, "21");
  const doc = normalizeMessage(file, "21");
  expect(parseMessageContent(picture)).toEqual([{ kind: "image", source: { kind: "url", url: imageUrl, originalUrl: imageUrl + "&imageType=origin" } }]);
  expect(parseMessageContent(image)).toEqual(parseMessageContent(picture));
  expect(parseMessageContent(file)).toContainEqual({ kind: "file", label: file.text, url: fileUrl });
  expect(parseMessageContent(doc)).toEqual(parseMessageContent(file));
  expect(resolveMessageImage(doc)).toBeUndefined();
  expect(projectMessage(image)).toMatchObject({ isSelf: true, imageUrl });
  expect(projectMessage(doc)).toMatchObject({ isSelf: false, imageUrl: null, fileUrl, text: file.text });
  expect(toUpsert(picture).imageUrl).toBe(imageUrl);
});

it("preserves an unquoted large wire ID without rounding it", async () => {
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ direct_messages: [file] }).replace('"9876543210123456789"', "9876543210123456789")));
  try {
    const [raw] = await fetchRawMessages("synthetic", { id: "22", isGroup: false, maxMid: "0", count: 1 });
    expect(raw.att_ids).toEqual(file.att_ids);
    expect(projectMessage(normalizeMessage(raw))).toMatchObject({ fileUrl });
  } finally {
    vi.unstubAllGlobals();
  }
});

it("prioritizes existing media and never guesses ambiguous, recalled or group attachments", () => {
  expect(normalizeMessage({ ...picture, fids: [33] }).imageUrl).toBe(weiboFileUrl(33));
  const url = "https://wx1.sinaimg.cn/large/example.jpg";
  const explicit = normalizeMessage({ ...picture, pic_infos: [{ original_pic: url }] });
  expect(resolveMessageImage(explicit)).toMatchObject({ url });
  expect(projectMessage(explicit).imageUrl).toBe(url);
  for (const att_ids of [null, [], [1, 2], [0], [-1], [1.2], ["1&x"], ["01"], [Number.MAX_SAFE_INTEGER + 1], [{}], "42"]) {
    expect(normalizeMessage({ ...picture, att_ids }).imageUrl).toBeUndefined();
  }
  for (const extra of [{ gid: 42 }, { group_chat_message_type: 1 }, { recipient_id: undefined }, { recall_status: 1 }, { media_type: 10 }]) {
    expect(normalizeMessage({ ...picture, ...extra }).fids).toBeUndefined();
  }
});

it("keeps the attachment in the existing portable format without guessing group IDs", () => {
  expect(recoverBody({ ...file }, file.id, new Set())?.fids).toEqual(file.att_ids);
  expect(recoverBody({ ...file, gid: 99 }, file.id, new Set())?.fids).toBeUndefined();
  expect(recoverBody({ ...file, att_ids: [12, 13] }, file.id, new Set())?.fids).toBeUndefined();
});

it("reprojects old DM rows after reopen only for their account and conversation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dm-media-"));
  const session = { accountId: "uid:21", ownUserId: "21", cookie: "synthetic" };
  const thread = { id: "22", isGroup: false };
  vi.stubEnv("WEIBO_IM_DB", join(dir, "legacy.sqlite"));
  try {
    resetStoreForTests();
    upsertMessages(session.accountId, "dm:22", [picture, file].map(raw => ({
      messageId: raw.id, ord: BigInt(raw.id), rawJson: JSON.stringify(raw), bodyText: raw.text,
      imageUrl: null, time: raw.time, isRecalled: false,
    })), 1);
    resetStoreForTests();
    const rows = cachedHistory(session, thread, 1, 20).messages.map(projectMessage);
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual(expect.objectContaining({ imageUrl }));
    expect(rows).toContainEqual(expect.objectContaining({ fileUrl }));
    expect(cachedHistory({ ...session, accountId: "uid:23" }, thread, 1, 20).messages).toEqual([]);
    expect(cachedHistory(session, { ...thread, isGroup: true }, 1, 20).messages).toEqual([]);
  } finally {
    await settleBackfillsForTests();
    // Reset reopens the configured store. Release legacy.sqlite before removal on Windows.
    vi.stubEnv("WEIBO_IM_DB", ":memory:");
    resetStoreForTests();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true });
  }
});
