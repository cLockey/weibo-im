import { mergePosts } from "@/domain/feed";
import type { FeedGroup, FeedPage, FeedPost } from "@/types/feed";
import { InvalidParamsError, UpstreamProtocolError, WeiboApiError } from "./errors";
import { parseFeedGroups, type WeiboFeedGroup } from "./feed-groups";
import { feedText, isHiddenFeedPost, parseFeedPost } from "./feed-post";
import { sessionForAccount } from "./mutation";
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
        ["id", "mid", "max_id", "gid", "group_id", "list_id", "listid"].includes(key)) return context?.source ?? value;
    return value;
  });
}

type FeedPath = "feed/friendstimeline" | "feed/allGroups" | "feed/groupstimeline" | "profile/followContent"
  | "statuses/mymblog" | "statuses/longtext";

async function requestFeed(session: ServerSession, path: FeedPath,
  params: URLSearchParams, signal: AbortSignal) {
  const url = "https://weibo.com/ajax/" + path + (params.size ? "?" + params : "");
  const payload = await fetchUpstreamJson(url, session.cookie, 12_000, undefined, readFeedJson, signal);
  checkBusinessError(payload);
  const result = object(payload);
  if (result.ok !== 1 && result.ok !== true) throw new UpstreamProtocolError("Weibo did not return a feed");
  return result;
}

// Reuse just the current account's group directory across pagination and badge
// checks. Opening the group menu always asks Weibo for the latest titles.
let directory: { accountId: string; groups: WeiboFeedGroup[]; until: number } | undefined;

async function loadGroups(session: ServerSession, signal: AbortSignal) {
  const result = await requestFeed(session, "feed/allGroups", new URLSearchParams(), signal);
  const groups = parseFeedGroups(result);
  signal.throwIfAborted();
  sessionForAccount(session.accountId);
  directory = { accountId: session.accountId, groups, until: Date.now() + 300_000 };
  return groups;
}

export async function readCustomGroups(session: ServerSession, signal: AbortSignal): Promise<FeedGroup[]> {
  const groups = await loadGroups(session, signal);
  return groups.filter(group => group.id !== "special").map(({ id, title }) => ({ id, title }));
}

async function resolveGroup(session: ServerSession, id: string, signal: AbortSignal): Promise<WeiboFeedGroup> {
  const cached = directory?.accountId === session.accountId && directory.until > Date.now()
    ? directory.groups.find(group => group.id === id) : undefined;
  if (cached) return cached;
  const groups = await loadGroups(session, signal);
  const group = groups.find(item => item.id === id);
  if (group) return group;
  if (id === "special") {
    // Some accounts only expose the official list ID in the following directory.
    // Never assemble a timeline from the (potentially partial) list of users.
    const info = await requestFeed(session, "profile/followContent", new URLSearchParams({ page: "1" }), signal);
    sessionForAccount(session.accountId);
    const special = object(info.data).specialAttention;
    const listId = special && referenceId(object(special).list_id);
    if (typeof listId === "string") {
      const found = { id, title: "特别关注", listId };
      groups.push(found);
      return found;
    }
  }
  throw new WeiboApiError("Weibo group unavailable", 404, "FEED_GROUP_UNAVAILABLE");
}

export async function readFeed(session: ServerSession, query: URLSearchParams, signal: AbortSignal): Promise<FeedPage> {
  const uid = query.has("uid") ? parseStringId(query.get("uid"), "uid") : null;
  const cursor = query.has("cursor") ? parseStringId(query.get("cursor"), "cursor") : null;
  const groupId = query.get("group");
  if (groupId !== null && (uid || (groupId !== "special" && !referenceId(groupId)))) {
    throw new InvalidParamsError("Invalid feed group");
  }
  let rows: unknown;
  let group: FeedGroup | undefined;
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
    const params = new URLSearchParams({ count: "25" });
    if (cursor) params.set("max_id", cursor);
    else params.set("refresh", "4");
    if (groupId) {
      const { id, title, listId } = await resolveGroup(session, groupId, signal);
      group = { id, title };
      params.set("list_id", listId);
      if (!cursor) params.set("fast_refresh", "1");
    } else {
      // Weibo Web's chronological timeline includes reposts.
      const latest = "11000" + session.ownUserId;
      params.set("list_id", latest);
      params.set("fid", latest);
      if (!cursor) params.set("since_id", "0");
    }
    const result = await requestFeed(session, group ? "feed/groupstimeline" : "feed/friendstimeline", params, signal);
    const page = group && !Array.isArray(result.statuses) ? object(result.data) : result;
    rows = page.statuses ?? page.list;
    nextCursor = referenceId(page.max_id_str ?? result.max_id_str) ?? referenceId(page.max_id ?? result.max_id) ?? null;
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
    if (!uid && !group && [false, 0, "0"].includes(row.user?.following) && post.author.id !== session.ownUserId) continue;
    parsed.push(post);
  }
  const posts = mergePosts([], parsed);
  // A group can return an empty page with a valid cursor to older entries.
  if (!rows.length && !group) nextCursor = null;
  if (invalid && !posts.length) {
    throw new UpstreamProtocolError("Unrecognized timeline entries");
  }
  return { posts, nextCursor, group };
}

export async function readLongText(session: ServerSession, id: string, signal: AbortSignal) {
  const result = await requestFeed(session, "statuses/longtext", new URLSearchParams({ id }), signal);
  const data = object(result.data);
  const text = (typeof data.longTextContent_raw === "string" && data.longTextContent_raw.trim()) || feedText(data.longTextContent);
  if (!text) throw new UpstreamProtocolError("Missing full post");
  return text;
}
