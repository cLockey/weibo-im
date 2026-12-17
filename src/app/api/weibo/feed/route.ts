import type { NextRequest } from "next/server";
import { readFeed } from "@/server/weibo/feed";
import { jsonResponse, toErrorResponse } from "@/server/weibo/http";
import { sessionForAccount } from "@/server/weibo/mutation";
import type { FeedResponse } from "@/types/feed";

export async function GET(request: NextRequest) {
  try {
    const query = request.nextUrl.searchParams;
    const session = sessionForAccount(query.get("accountId"));
    const page = await readFeed(session, query, request.signal);
    sessionForAccount(session.accountId);
    return jsonResponse<FeedResponse>({ ok: true, accountId: session.accountId, ...page });
  } catch (error) {
    return toErrorResponse(error);
  }
}
