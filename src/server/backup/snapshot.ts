import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { messageBody, type ChatRecord, type Thread } from "./protocol";
import { quoteSourceId } from "@/server/weibo/normalize";
import { normalizeReactions } from "@/server/weibo/reactions";
import { parsePictureInfos } from "@/domain/im/message-image";
import { verifiedReceiptSource } from "@/server/store/outgoing-quotes";

export const columns = `message_id, time, raw_json, original_json, quote_source_id, ${verifiedReceiptSource} as receipt_source_id, preserved_text,
  preserved_image, is_recalled, summary_only, first_seen_at, last_seen_at`;

function portableBody(json: string) {
  // Explicit, recursive field projection. Login, cookies, device settings and extension fields
  // never become part of the logical protocol, even if present in an upstream envelope.
  const raw = JSON.parse(json, (_key, value) => (value === null ? undefined : value));
  for (const body of [raw, raw.source_msg]) {
    if (!body || typeof body !== "object") continue;
    if (body.pic_infos) body.pic_infos = parsePictureInfos(body.pic_infos);
    if (body.attitude_info)
      body.attitude_info = {
        attitudes: normalizeReactions(body.attitude_info.attitudes).map((r) => ({
          name: r.name,
          count: r.count,
          selected: r.selected ? 1 : undefined,
        })),
      };
  }
  // The live store keeps upstream JSON, while a v1 archive has canonical types. Let
  // the schema identify mismatches, so IDs and numeric-looking text stay strings.
  const parsed = messageBody.safeParse(raw);
  if (parsed.success) return parsed.data;
  for (const issue of parsed.error.issues) {
    if (issue.code !== "invalid_type" || !issue.path.length) continue;
    const key = issue.path[issue.path.length - 1];
    const parent = issue.path.slice(0, -1).reduce((value, part) => value?.[part], raw);
    const value = parent?.[key];
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (issue.expected === "number" && /^[+-]?\d+$/.test(trimmed) && Number.isSafeInteger(Number(trimmed))) {
      parent[key] = Number(trimmed);
    } else if ((issue.expected === "object" || issue.expected === "array") && !trimmed) {
      delete parent[key];
    }
  }
  // Re-check every constraint. A malformed nonempty field or a missing required
  // value must still stop publication, including when another field was repaired.
  return messageBody.parse(raw);
}

export function recordQuote(record: ChatRecord) {
  return record.quote || quoteSourceId(record.original ?? record.message) || null;
}

// Chat text is user-authored content. Strip transport credentials only from structured
// remote addresses, after locating any local bytes using the original address.
export function portableAddress(value: string) {
  if (!/^(?:https?:)?\/\//i.test(value)) return value;
  let url: URL;
  try {
    url = new URL(value, "https://invalid.invalid");
  } catch {
    return value;
  }
  let changed = !!(url.username || url.password);
  url.username = "";
  url.password = "";
  for (const name of [...url.searchParams.keys()]) {
    if (
      /^(?:access_token|refresh_token|gsid|cookie|subp?|st|auth(?:orization|_key)?|ticket|token|signature|x-amz-.+|x-oss-.+)$/i.test(
        name,
      )
    ) {
      url.searchParams.delete(name);
      changed = true;
    }
  }
  return changed ? url.toString() : value;
}
export function portableRecord(record: ChatRecord): ChatRecord {
  return JSON.parse(
    JSON.stringify(record, (key, value) =>
      typeof value === "string" && /^(image|imageUrl|avatar_large|.*_pic|.*url.*)$/i.test(key)
        ? portableAddress(value)
        : value,
    ),
  );
}

export function readRecord(row: Record<string, SQLOutputValue>): ChatRecord {
  return {
    id: String(row.message_id),
    time: Number(row.time),
    message: portableBody(String(row.raw_json)),
    original: row.original_json ? portableBody(String(row.original_json)) : null,
    quote: row.quote_source_id as string | null,
    ...(typeof row.receipt_source_id === "string" && { outgoingQuote: row.receipt_source_id }),
    text: row.preserved_text as string | null,
    image: row.preserved_image as string | null,
    recalled: !!row.is_recalled,
    summaryOnly: !!row.summary_only,
    firstSeen: Number(row.first_seen_at),
    lastSeen: Number(row.last_seen_at),
    attachments: [],
  };
}

export function listThreads(db: DatabaseSync, account: string): Thread[] {
  const keys = db
    .prepare(
      `select conversation_key as k from messages where account_id=?
    union select conversation_key from message_ranges where account_id=?
    union select conversation_key from contacts where account_id=?
    union select conversation_key from backup_conversations where account_id=? order by 1`,
    )
    .all(account, account, account, account);
  const names = db.prepare(`select coalesce(
    (select coalesce(json_extract(raw_json,'$.user.name'),json_extract(raw_json,'$.user.screen_name'))
     from contacts where account_id=? and conversation_key=?),
    (select name from backup_conversations where account_id=? and conversation_key=?)) as name`);
  const spans = db.prepare(`select cast(min_ord as text) as first, cast(max_ord as text) as last,
    reached_start from message_ranges where account_id=? and conversation_key=? order by min_ord`);
  return keys
    .filter((row) => /^(dm|group):[1-9]\d{0,31}$/.test(String(row.k)))
    .map((row) => {
      const key = String(row.k);
      return {
        key,
        name: String(names.get(account, key, account, key)?.name || key),
        pages: [],
        ranges: spans
          .all(account, key)
          .map((s) => ({ first: String(s.first), last: String(s.last), reachedStart: !!s.reached_start })),
      };
    });
}
