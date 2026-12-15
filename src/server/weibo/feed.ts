import { mergePosts } from "@/domain/feed";
import type { FeedPage, FeedPost } from "@/types/feed";
import { InvalidParamsError, UpstreamProtocolError } from "./errors";
import { feedText, isHiddenFeedPost, parseFeedPost } from "./feed-post";
import { referenceId } from "./normalize";
import { checkBusinessError } from "./protocol";
import { fetchUpstreamJson } from "./service";
import type { ServerSession } from "./session";
import { parseStringId } from "./validation";

function object(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  throw new UpstreamProtocolError("Unexpected feed response");
}

async function readFeedJson(response: Response) {
  // Preserve integer IDs exactly even if an upstream response omits the string variants.
  return JSON.parse(await response.text(), (key, value, context?: { source?: string }) => {
    if (typeof value === "number" && !Number.isSafeInteger(value) &&
        ["id", "mid", "max_id"].includes(key)) return context?.source ?? value;
    return value;
  });
}

async function requestFeed(session: ServerSession, path: "feed/friendstimeline" | "statuses/mymblog" | "statuses/longtext",
  params: URLSearchParams, signal: AbortSignal) {
  const url = "https://weibo.com/ajax/" + path + "?" + params;
  const payload = await fetchUpstreamJson(url, session.cookie, 12_000, undefined, readFeedJson, signal);
  checkBusinessError(payload);
  const result = object(payload);
  if (result.ok !== 1 && result.ok !== true) throw new UpstreamProtocolError("Weibo did not return a feed");
  return result;
}

export async function readFeed(session: ServerSession, query: URLSearchParams, signal: AbortSignal): Promise<FeedPage> {
  const uid = query.has("uid") ? parseStringId(query.get("uid"), "uid") : null;
  const cursor = query.has("cursor") ? parseStringId(query.get("cursor"), "cursor") : null;
  let rows: unknown;
  let nextCursor: string | null;
  if (uid) {
    // A profile's since_id can include a non-numeric suffix or be entirely absent.
    const page = Number(cursor ?? 1);
    if (!Number.isSafeInteger(page) || page > 100_000) throw new InvalidParamsError("Invalid profile page");
    const params = new URLSearchParams({ uid, page: String(page), feature: "0" });
    const result = await requestFeed(session, "statuses/mymblog", params, signal);
    rows = object(result.data).list;
    nextCursor = page < 100_000 ? String(page + 1) : null;
  } else {
    // Weibo Web's “最新微博” group includes reposts. since_id is an incremental
    // filter, while max_id is an inclusive cursor for older posts.
    const group = "11000" + session.ownUserId;
    const params = new URLSearchParams({ list_id: group, fid: group, count: "25" });
    if (cursor) params.set("max_id", cursor);
    else {
      params.set("since_id", "0");
      params.set("refresh", "4");
    }
    const result = await requestFeed(session, "feed/friendstimeline", params, signal);
    rows = result.statuses;
    nextCursor = referenceId(result.max_id_str) ?? referenceId(result.max_id) ?? null;
    if (cursor && nextCursor && BigInt(nextCursor) >= BigInt(cursor)) nextCursor = null;
  }

  if (!Array.isArray(rows)) throw new UpstreamProtocolError("Missing timeline entries");
  const parsed: FeedPost[] = [];
  let invalid = 0;
  for (const row of rows) {
    const post = parseFeedPost(row);
    if (!post) {
      if (!isHiddenFeedPost(row)) invalid++;
      continue;
    }
    if (uid && post.author.id !== uid) continue;
    if (!uid && [false, 0, "0"].includes(row.user?.following) && post.author.id !== session.ownUserId) continue;
    parsed.push(post);
  }
  const posts = mergePosts([], parsed);
  if (!rows.length) nextCursor = null;
  if (invalid && !posts.length) {
    throw new UpstreamProtocolError("Unrecognized timeline entries");
  }
  return { posts, nextCursor };
}

export async function readLongText(session: ServerSession, id: string, signal: AbortSignal) {
  const result = await requestFeed(session, "statuses/longtext", new URLSearchParams({ id }), signal);
  const data = object(result.data);
  const text = (typeof data.longTextContent_raw === "string" && data.longTextContent_raw.trim()) || feedText(data.longTextContent);
  if (!text) throw new UpstreamProtocolError("Missing full post");
  return text;
}
