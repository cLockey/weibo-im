import type { NextRequest } from "next/server";
import { readCustomGroups } from "@/server/weibo/feed";
import { jsonResponse, toErrorResponse } from "@/server/weibo/http";
import { sessionForAccount } from "@/server/weibo/mutation";

export async function GET(request: NextRequest) {
  try {
    const session = sessionForAccount(request.nextUrl.searchParams.get("accountId"));
    const groups = await readCustomGroups(session, request.signal);
    sessionForAccount(session.accountId);
    return jsonResponse({ ok: true, accountId: session.accountId, groups });
  } catch (error) {
    return toErrorResponse(error);
  }
}
