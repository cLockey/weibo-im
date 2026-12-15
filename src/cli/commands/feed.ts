import { mergePosts } from "@/domain/feed";
import type { FeedGroup, FeedPost, FeedResponse } from "@/types/feed";
import { expectNoExtraPositionals, parseCommandArgs, parseIntegerOption, requireStringOption } from "../args";
import { connectToDesktop } from "../client";
import { shouldRenderJson, writeJson, writeWarning, type CliContext } from "../context";
import { EXIT_SUCCESS, RequestFailedError, UsageError } from "../errors";
import { formatUtcTimestamp, renderTable, toSingleLine, truncateToWidth } from "../format";
import { FEED_HELP, FEED_USAGE } from "../help";

const idPattern = /^[1-9]\d{0,18}$/;

function startOfWindow(days: number) {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() - days + 1);
  return date.getTime();
}

function projectPost({ id, url, author, createdAt, text, longText }: FeedPost) {
  return {
    id, url, author: { id: author.id, name: author.name },
    createdAt: new Date(createdAt).toISOString(), text, longText,
  };
}

export async function runFeed(context: CliContext, argv: string[]): Promise<number> {
  const parsed = parseCommandArgs(argv, {
    account: { type: "string" }, group: { type: "string" }, uid: { type: "string" },
    days: { type: "string" }, search: { type: "string" }, before: { type: "string" },
    "max-pages": { type: "string" }, longtext: { type: "string" },
  }, FEED_USAGE);
  if (parsed.helpRequested) {
    context.stdout(FEED_HELP);
    return EXIT_SUCCESS;
  }
  expectNoExtraPositionals(parsed.positionals, 0, FEED_USAGE);
  const option = (key: string) => requireStringOption(parsed.values, key);
  const accountId = option("account");
  const group = option("group");
  const uid = option("uid");
  const before = option("before");
  const id = option("longtext");
  const search = option("search")?.trim();
  if (!accountId || !/^uid:\d{1,20}$/.test(accountId)) throw new UsageError("expected --account uid:<id>", FEED_USAGE);
  for (const [key, value] of Object.entries({ uid, before, longtext: id, group })) {
    if (value !== undefined && !idPattern.test(value) && !(key === "group" && value === "special")) {
      throw new UsageError("--" + key + " requires a valid ID", FEED_USAGE);
    }
  }
  if (group && uid) throw new UsageError("choose either --group or --uid", FEED_USAGE);
  if (id && [group, uid, before, search, option("days"), option("max-pages")].some(value => value !== undefined)) {
    throw new UsageError("--longtext cannot be combined with timeline options", FEED_USAGE);
  }
  if (search === "") throw new UsageError("--search requires nonempty text", FEED_USAGE);
  const days = parseIntegerOption(option("days"), "--days", 0, 1, 31, FEED_USAGE);
  const since = days ? startOfWindow(days) : null;
  const maxPages = parseIntegerOption(option("max-pages"), "--max-pages", days ? 4 : 1, 1, 20, FEED_USAGE);
  const json = shouldRenderJson(context, parsed.global);
  const { client } = await connectToDesktop(context, parsed.global.server);

  if (id) {
    const result = await client.getJson<{ ok: boolean; accountId: string; text: string }>(
      "/api/weibo/feed/longtext", { accountId, id }
    );
    if (!result.ok || result.accountId !== accountId || typeof result.text !== "string") {
      throw new RequestFailedError("Unexpected long text response or account change");
    }
    if (json) writeJson(context, { ok: true, accountId, id, text: result.text });
    else context.stdout(result.text + "\n");
    return EXIT_SUCCESS;
  }

  const rows: FeedPost[] = [];
  let selected: FeedGroup | null = null;
  let pages = 0;
  let cursor = before;
  let stalled = false;
  while (pages < maxPages) {
    const page: FeedResponse = await client.getJson<FeedResponse>("/api/weibo/feed", { accountId, group, uid, cursor });
    if (!page.ok || page.accountId !== accountId || page.group?.id !== group || !Array.isArray(page.posts)
        || (uid && page.posts.some(post => post.author.id !== uid))) {
      throw new RequestFailedError("Unexpected feed response or scope change");
    }
    pages++;
    if (page.group) selected = { id: page.group.id, title: page.group.title };
    const recent = since === null ? page.posts : page.posts.filter(post => post.createdAt >= since);
    rows.push(...recent);
    // A profile may initially show only a pinned post. Empty group pages also
    // occur and can't establish a date boundary.
    const firstProfilePage = uid && (!cursor || cursor === "1");
    if (page.nextCursor === null || (!firstProfilePage && page.posts.length && !recent.length)) {
      cursor = undefined;
      break;
    }
    const next: string = page.nextCursor;
    if (typeof next !== "string" || !idPattern.test(next)) throw new RequestFailedError("Invalid feed cursor");
    // Profile pages increase, while the chronological and group timelines count down.
    if (cursor && (uid ? BigInt(next) <= BigInt(cursor) : BigInt(next) >= BigInt(cursor))) {
      stalled = true;
      cursor = undefined;
      break;
    }
    cursor = next;
  }

  const needle = search?.toLowerCase();
  const posts = mergePosts([], rows).filter(post => !needle || post.text.toLowerCase().includes(needle)
    || post.repost?.text.toLowerCase().includes(needle));
  const truncated = stalled || !!cursor;
  if (json) {
    writeJson(context, {
      ok: true, accountId, group: selected, uid: uid ?? null, since: since === null ? null : new Date(since).toISOString(),
      search: search ?? null, before: before ?? null, pages, count: posts.length, truncated,
      hasMore: !!cursor, nextCursor: cursor ?? null,
      posts: posts.map(post => ({ ...projectPost(post), repost: post.repost && projectPost(post.repost) })),
    });
  } else {
    context.stdout(renderTable(["ID", "TIME (UTC)", "AUTHOR", "TEXT", "URL"], posts.map(post => [
      post.id, formatUtcTimestamp(post.createdAt / 1000), truncateToWidth(toSingleLine(post.author.name), 20),
      truncateToWidth(toSingleLine(post.text + (post.repost ? " ↻ " + post.repost.text : "")), 60), post.url,
    ])) || "No matching posts in the fetched pages.\n");
    if (truncated) writeWarning(context, cursor ? "Partial feed. Continue with --before " + cursor : "Feed cursor stalled.");
  }
  return EXIT_SUCCESS;
}
