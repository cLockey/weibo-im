export interface FeedAuthor {
  id: string;
  name: string;
  avatar: string;
}

export interface FeedPost {
  id: string;
  url: string;
  author: FeedAuthor;
  /** Publication time in milliseconds. */
  createdAt: number;
  text: string;
  longText: boolean;
  images: { url: string; previewUrl: string }[];
  videos: { url?: string; poster?: string }[];
  repost?: FeedPost;
  reposts: number;
  comments: number;
  likes: number;
}

/** "special" always resolves to this account's official 特别关注 group. */
export interface FeedGroup {
  id: string;
  title: string;
}

export interface FeedPage {
  group?: FeedGroup;
  posts: FeedPost[];
  nextCursor: string | null;
}

export type FeedResponse = FeedPage & { ok: true; accountId: string };
