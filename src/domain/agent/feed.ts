import type { AgentFeedScope, ConversationReference } from "@/types/agent";
import type { FeedAuthor, FeedGroup, FeedPost } from "@/types/feed";

export type AuthorChoice = Pick<FeedAuthor, "id" | "name">;

/** Keep display names on the client. A question only needs identifiers. */
export interface FeedTarget {
  accountId: string;
  group?: FeedGroup;
  authors?: AuthorChoice[];
}

export type AgentScope = ConversationReference[] | FeedTarget;

export interface FeedSource {
  current: FeedTarget;
  group?: FeedGroup;
  candidates: AuthorChoice[];
}

export function restoreFeedTarget(feed: AgentFeedScope, source: FeedSource): FeedTarget {
  const { accountId, authorIds, groupId } = feed;
  if (authorIds?.length) {
    const authors = authorIds.map(id => source.candidates.find(author => author.id === id) ?? { id, name: "博主 " + id });
    return { accountId, authors };
  }
  if (!groupId) return { accountId };
  const group = source.group?.id === groupId ? source.group :
    { id: groupId, title: groupId === "special" ? "特别关注" : "自定义分组 " + groupId };
  return { accountId, group };
}

export function feedIdentifiers({ accountId, group, authors }: FeedTarget): AgentFeedScope {
  if (authors?.length) return { accountId, authorIds: authors.map(author => author.id) };
  return group ? { accountId, groupId: group.id } : { accountId };
}

export function sameFeed(a: AgentFeedScope, b: AgentFeedScope) {
  return a.accountId === b.accountId && a.groupId === b.groupId &&
    a.authorIds?.toSorted().join(",") === b.authorIds?.toSorted().join(",");
}

export function feedLabel(target: FeedTarget, privacy: boolean) {
  if (target.authors?.length) {
    if (privacy) return target.authors.length + " 位博主";
    return target.authors.map(author => author.name).join("、");
  }
  if (!target.group) return "全部关注";
  return privacy && target.group.id !== "special" ? "分组 · ****" : target.group.title;
}

export function feedAuthors(posts: FeedPost[], current?: FeedAuthor | null) {
  const authors = new Map<string, AuthorChoice>();
  function add({ id, name }: FeedAuthor) {
    if (!authors.has(id)) authors.set(id, { id, name });
  }
  if (current) add(current);
  for (const post of posts) {
    add(post.author);
    if (post.repost) add(post.repost.author);
  }
  return [...authors.values()];
}

/** Both the ACP prompt and the copyable command use these exact selectors. */
export function feedCommands({ accountId, groupId, authorIds }: AgentFeedScope, cli = "weibo-im"): string[] {
  const validId = (id: string) => /^[1-9]\d{0,18}$/.test(id);
  if (!/^uid:\d{1,20}$/.test(accountId) ||
      (groupId !== undefined && groupId !== "special" && !validId(groupId)) ||
      (authorIds && (groupId !== undefined || !authorIds.length || authorIds.length > 5 || !authorIds.every(validId)))) {
    throw new Error("微博范围无效，请重新选择");
  }
  const base = cli + " feed --account " + accountId;
  if (authorIds) return authorIds.map(id => base + " --uid " + id + " --json");
  return [base + (groupId ? " --group " + groupId : "") + " --json"];
}
