import type { NextRequest } from "next/server";
import { readLongText } from "@/server/weibo/feed";
import { jsonResponse, toErrorResponse } from "@/server/weibo/http";
import { sessionForAccount } from "@/server/weibo/mutation";
import { parseStringId } from "@/server/weibo/validation";

export async function GET(request: NextRequest) {
  try {
    const query = request.nextUrl.searchParams;
    const session = sessionForAccount(query.get("accountId"));
    const text = await readLongText(session, parseStringId(query.get("id"), "id"), request.signal);
    sessionForAccount(session.accountId);
    return jsonResponse({ ok: true, accountId: session.accountId, text });
  } catch (error) {
    return toErrorResponse(error);
  }
}
