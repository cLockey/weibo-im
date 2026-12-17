import { canonicalizePublicAvatarUrl } from "@/domain/im/avatar";
import { isPictureId, protocolPictureUrl } from "@/domain/im/message-image";
import type { FeedPost } from "@/types/feed";
import { referenceId } from "./normalize";

type RecordValue = Record<string, unknown>;

function record(value: unknown): RecordValue {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {};
}

function string(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function flag(value: unknown): boolean {
  return value === true || value === 1 || value === "1";
}

function count(value: unknown): number {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function publicationTime(value: unknown): number {
  const date = string(value);
  if (typeof value === "number" || /^\d+$/.test(date)) {
    // Date.parse("0") returns a real date in V8. Only accept seconds or milliseconds here.
    const n = count(value);
    return n >= 1e12 ? n : n * 1000;
  }
  return Date.parse(date);
}

const entities: Record<string, string> = {
  amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", nbsp: " ", hellip: "…",
};

/** The web text and longTextContent fields can contain links, line breaks and emoji markup.
 * Convert them to plain text for React. Never carry over arbitrary links or image sources. */
export function feedText(value: unknown): string {
  return string(value)
    .replace(/<([a-z]+)\b[^<>]*>|<\/[a-z]+\s*>/gi, (tag, name?: string) => {
      if (/^<br\b|^<\/(?:p|div)>/i.test(tag)) return "\n";
      if (name?.toLowerCase() === "img") return /\balt\s*=\s*(["'])(.*?)\1/i.exec(tag)?.[2] ?? "";
      return "";
    })
    .replace(/&(amp|quot|apos|lt|gt|nbsp|hellip|#\d{1,7}|#x[\da-fA-F]{1,6});/g, (token, key: string) => {
      if (key[0] !== "#") return entities[key];
      const point = key[1] === "x" ? parseInt(key.slice(2), 16) : Number(key.slice(1));
      return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff)
        ? String.fromCodePoint(point) : token;
    })
    .trim();
}

function picture(...sources: unknown[]): string | undefined {
  for (const source of sources) {
    const url = protocolPictureUrl(record(source).url ?? source);
    if (url) return url;
  }
}

function postImages(post: RecordValue, mixed: RecordValue[]): FeedPost["images"] {
  const infos = record(post.pic_infos);
  const ids = Array.isArray(post.pic_ids) ? post.pic_ids.filter(isPictureId) : [];
  const pictures = [
    ...mixed.filter(item => item.type === "pic").map(item => item.data),
    ...(ids.length ? ids.map(id => infos[id]).filter(Boolean) : Object.values(infos)),
  ];
  if (!pictures.length && Array.isArray(post.pic_infos)) pictures.push(...post.pic_infos);
  if (!pictures.length && Array.isArray(post.pics)) pictures.push(...post.pics);
  if (!pictures.length) pictures.push(post);

  const images: FeedPost["images"] = [];
  const seen = new Set<string>();
  for (const value of pictures) {
    const pic = record(value);
    const preview = picture(pic.bmiddle, pic.bmiddle_pic, pic.mw690, pic.url, pic.thumbnail, pic.thumbnail_pic);
    const url = picture(pic.largest, pic.large, pic.original, pic.original_pic) ?? preview;
    if (!url || seen.has(url)) continue;
    images.push({ url, previewUrl: preview ?? url });
    seen.add(url);
  }
  return images;
}

function videoUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 8192) return;
  const url = URL.parse(value.startsWith("//") ? "https:" + value : value);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port) return;
  if (!/^(?:[a-z0-9-]+\.)+(?:weibocdn\.com|us\.sinaimg\.cn)$/.test(url.hostname)) return;
  return url.href;
}

function videoSource(page: RecordValue): FeedPost["videos"][number] {
  const media = record(page.media_info);
  const urls = record(page.urls);
  const playback = Array.isArray(media.playback_list) ? media.playback_list : [];
  const url = [
    media.stream_url_hd, media.mp4_hd_url, media.mp4_720p_mp4, media.mp4_sd_url, media.stream_url,
    urls.mp4_720p_mp4, urls.mp4_hd_mp4, urls.mp4_ld_mp4,
    ...playback.map(entry => record(record(entry).play_info).url),
  ].map(videoUrl).find(Boolean);
  const poster = picture(page.page_pic, page.pic_info, media.poster, media.cover_image);
  // The card can still open the original post when there is no embeddable stream.
  return { url, poster };
}

export function isHiddenFeedPost(value: unknown): boolean {
  const post = record(value);
  return flag(post.deleted) || flag(post.is_ad) || flag(post.isAd) || !!post.ad_data || !!referenceId(post.adid);
}

function readPost(value: unknown, includeRepost: boolean): FeedPost | null {
  const post = record(value);
  if (isHiddenFeedPost(post)) return null;
  const user = record(post.user);
  const id = referenceId(post.idstr) ?? referenceId(post.mid) ?? referenceId(post.id);
  const uid = referenceId(user.idstr) ?? referenceId(user.id);
  const createdAt = publicationTime(post.created_at);
  if (!id || !uid || !Number.isFinite(createdAt) || createdAt <= 0 || createdAt > 8.64e15) return null;

  const mblogid = string(post.mblogid) || string(post.bid);
  const url = /^[a-zA-Z0-9]{1,32}$/.test(mblogid)
    ? "https://weibo.com/" + uid + "/" + mblogid : "https://weibo.com/detail/" + id;
  const items = record(post.mix_media_info).items;
  const mixed = Array.isArray(items) ? items.map(record) : [];
  const videos = mixed.filter(item => item.type === "video").map(item => videoSource(record(item.data)));
  const page = record(post.page_info);
  if (!videos.length && (page.type === "video" || page.object_type === "video")) videos.push(videoSource(page));
  const original = includeRepost && post.retweeted_status;
  const repost = original ? readPost(original, false) : null;
  const text = string(post.text_raw) || feedText(post.text);
  return {
    id, url, createdAt,
    author: {
      id: uid,
      name: string(user.screen_name) || string(user.name) || "微博用户",
      avatar: canonicalizePublicAvatarUrl(picture(user.avatar_large, user.profile_image_url, user.avatar_hd)),
    },
    text: original && !repost ? [text, "[原微博不可见]"].filter(Boolean).join("\n\n") : text,
    longText: flag(post.isLongText) || flag(post.is_long_text),
    images: postImages(post, mixed),
    videos,
    ...(repost ? { repost } : {}),
    reposts: count(post.reposts_count),
    comments: count(post.comments_count),
    likes: count(post.attitudes_count),
  };
}

export function parseFeedPost(value: unknown): FeedPost | null {
  return readPost(value, true);
}
