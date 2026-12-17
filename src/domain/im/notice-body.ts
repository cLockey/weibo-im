import type { WeiboMessage } from "@/types/im";
import { maskMessageMentions } from "./emoticon";
import { buildMessageBody, type MessageSegment } from "./message-body";

// Older history may lack template parameters. These patterns apply only to
// already-classified notices, never to ordinary conversation text.
function maskNoticeActors(text: string) {
  const join = /^(.+?)(\s*加入了?(?:本|该)?群(?:聊)?[。！!]?)$/u.exec(text);
  if (join && !/^(?:你|新成员|有新成员|成员)$/.test(join[1])) {
    const action = /(邀请|同意)/u.exec(join[1]);
    return (action ? "**** " + action[1] + " ****" : "****") + join[2];
  }
  return text
    .replace(/^.+?\s*将\s*.+?(\s*设为管理员[。！!]?)$/u, "**** 将 ****$1")
    .replace(/^.+?(\s*(?:退出了?|离开了?)群(?:聊)?[。！!]?)$/u, "****$1")
    .replace(/^.+?(\s*被移出群(?:聊)?[。！!]?)$/u, "****$1")
    .replace(/^恭喜(?!你(?:升级至|获得|解锁)).+?((?:今日|本期)?(?:获得|蝉联)“.+?”标识|(?:首位)?升级至)/u, "恭喜****$1")
    .replace(/^(?!你是).+?(\s*是本轮最佳手气[。！!]?)$/u, "****$1")
    .replace(/^你领取了.+的(.*?红包)/u, "你领取了****的$1")
    .replace(/^.+?(\s*发出红包消息)/u, "****$1");
}

function emptyNotice(message: WeiboMessage) {
  if (message.is_redenvelope === 1 && message.media_type === 13) return "收到红包，请在手机上查看";
  if (message.banner?.kind === "known") return message.banner.label;
  if (message.groupNotice) return message.groupNotice;
  if (message.url_objects?.length) return "分享的链接";
  if (message.kind === "join-notice" || message.isJoinNotice) return "有新成员加入群聊";
  return "微博未提供通知正文";
}

export function buildNoticeBody(message: WeiboMessage, privacy: boolean, names: readonly string[]): MessageSegment[] {
  if (!privacy && (message.content || message.text)?.trim() !== "系统通知") {
    const segments = buildMessageBody(message);
    if (segments.length) return segments;
  }
  // Use plain text for privacy mode. No original profile URLs, card titles
  // or attachment metadata should end up in the DOM or the copy menu.
  let text = (message.maskedNotice || message.content || message.text || "").trim();
  if (!text || text === "系统通知") text = emptyNotice(message);
  if (privacy) {
    if (!message.maskedNotice) text = text.split("\n").map(maskNoticeActors).join("\n");
    text = maskMessageMentions(text.replace(/https?:\/\/[^\s<>"'【】「」（），。！？；、]+/giu, "[链接]"), names);
    for (const name of names) {
      if (name && text.includes(name)) text = text.replaceAll(name, "****");
    }
  }
  return [{ kind: "text", text }];
}
