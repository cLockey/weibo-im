import type { FeedPost } from "@/types/feed";

export type FeedPosition = Pick<FeedPost, "id" | "createdAt">;

/** The web timeline can include pinned posts and repeat the boundary of the last page. */
export function newestFirst(a: FeedPosition, b: FeedPosition) {
  return b.createdAt - a.createdAt || b.id.length - a.id.length || b.id.localeCompare(a.id);
}

export function mergePosts(posts: FeedPost[], incoming: FeedPost[]) {
  const byId = new Map(posts.map(post => [post.id, post]));
  for (const post of incoming) {
    if (!byId.has(post.id)) byId.set(post.id, post);
  }
  return Array.from(byId.values()).sort(newestFirst);
}
