import type { FeedGroup } from "@/types/feed";
import { UpstreamProtocolError } from "./errors";
import { referenceId } from "./normalize";

export interface WeiboFeedGroup extends FeedGroup {
  listId: string;
}

function titleOf(item: Record<string, unknown>) {
  for (const value of [item.title, item.navigation_title, item.name]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

/** Only official 特别关注 and the account's own lists use the group timeline.
 * Other default tabs and channels have different semantics and APIs. */
export function parseFeedGroups(payload: Record<string, unknown>): WeiboFeedGroup[] {
  const categories = payload.groups ?? (payload.data as { groups?: unknown } | undefined)?.groups;
  if (!Array.isArray(categories)) throw new UpstreamProtocolError("Missing feed groups");
  const groups = new Map<string, WeiboFeedGroup>();
  for (const category of categories) {
    if (!Array.isArray(category?.group) || Number(category.group_type) === 1) continue;
    const categoryName = titleOf(category);
    const custom = ["我的分组", "我的分組", "自定义分组", "自訂分組"].includes(categoryName);
    const defaults = ["默认分组", "默認分組", "預設分組", ""].includes(categoryName);
    for (const item of category.group) {
      if (!item || typeof item !== "object") continue;
      const title = titleOf(item);
      const systemList = String(item.sysgroup) === "1" && String(item.type) === "0";
      const special = !custom && (systemList || (defaults && (title === "特别关注" || title === "特別關注")));
      // Weibo also puts the system-only 悄悄关注 tab under 我的分组.
      if (!special && (!custom || !title || String(item.type) === "5" || title === "悄悄关注" || title === "悄悄關注")) continue;
      const gid = referenceId(item.gid) ?? referenceId(item.group_id);
      const listId = referenceId(item.list_idstr) ?? referenceId(item.list_id) ?? referenceId(item.listid) ?? gid;
      if (!listId) continue;
      const id = special ? "special" : gid ?? listId;
      if (!groups.has(id)) groups.set(id, { id, listId, title: special ? "特别关注" : title });
    }
  }
  return [...groups.values()];
}
