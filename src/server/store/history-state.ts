import { getDatabase } from "./db";
import { listRanges } from "./ranges";

export type DateStop = "budget" | "crossed" | "stalled";

interface Progress {
  head: string | null;
  pause_at: string | null;
  stalled_at: string | null;
  target: number | null;
  cursor: string | null;
  stop: DateStop | null;
}

export function historyProgress(account: string, key: string) {
  return getDatabase().prepare("select * from history_progress where account_id=? and conversation_key=?")
    .get(account, key) as unknown as Progress | undefined;
}

/** Persist the facts, derive the verdict. A snapshot or imported row outside
 * the chain invalidates completeness even if it bypassed the network reader. */
export function historyStatus(account: string, key: string) {
  const progress = historyProgress(account, key);
  const ranges = listRanges(account, key);
  const bounds = getDatabase().prepare(`select
    (select message_id from messages where account_id=? and conversation_key=? order by message_ord limit 1) as low,
    (select message_id from messages where account_id=? and conversation_key=? order by message_ord desc limit 1) as high`)
    .get(account, key, account, key);
  const first = ranges[0];
  const head = progress?.head ?? null;
  const anchored = head !== null && head === bounds?.high;
  const earliest = Boolean(first?.reachedStart && String(first.minOrd) === bounds?.low);
  const connected = Boolean(anchored && ranges.length === 1 &&
    String(first.minOrd) === bounds?.low && String(first.maxOrd) === head);
  const gap = ranges.length > 1 || Boolean(head && !connected);
  const status = connected && earliest ? "complete" : gap ? "incomplete" : "unknown";
  return {
    status, head, earliest, connected,
    date: progress?.stop ? { start: progress.target, cursor: progress.cursor, stop: progress.stop } : null,
    intervals: ranges.map(r => ({ first: String(r.minOrd), last: String(r.maxOrd) })),
    gaps: ranges.slice(1).map((r, i) => ({ after: String(ranges[i].maxOrd), before: String(r.minOrd) })),
  };
}

/** A short page can pause the scroller. Only an explicit upstream terminal
 * proof could set message_ranges.reached_start, which WebIM does not supply. */
export function recordPage(account: string, key: string, before: string, low: bigint | null,
  high: bigint | null, short: boolean) {
  const db = getDatabase();
  if (before === "0" && high !== null) {
    db.prepare(`insert into history_progress(account_id,conversation_key,head) values(?,?,?)
      on conflict(account_id,conversation_key) do update set head=excluded.head`).run(account, key, String(high));
  }
  if (before !== "0" && low === null) {
    db.prepare(`insert into history_progress(account_id,conversation_key,stalled_at) values(?,?,?)
      on conflict(account_id,conversation_key) do update set stalled_at=excluded.stalled_at`).run(account, key, before);
  } else if (low !== null) {
    db.prepare(`insert into history_progress(account_id,conversation_key,pause_at) values(?,?,?)
      on conflict(account_id,conversation_key) do update set
        pause_at=case when cast(pause_at as integer)<? then pause_at else excluded.pause_at end,
        stalled_at=case when cast(stalled_at as integer)<=? then stalled_at end`)
      .run(account, key, short ? String(low) : null, low, low);
  }
}

export function recordDate(account: string, key: string, target: number, cursor: string, stop: DateStop) {
  getDatabase().prepare(`insert into history_progress(account_id,conversation_key,target,cursor,stop) values(?,?,?,?,?)
    on conflict(account_id,conversation_key) do update set target=excluded.target,cursor=excluded.cursor,stop=excluded.stop`)
    .run(account, key, target, cursor, stop);
}
