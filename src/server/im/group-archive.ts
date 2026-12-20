import { getMessageId } from "@/domain/im/message";
import { getServerSession, type ServerSession } from "@/server/weibo/session";
import { readContacts } from "./read-through";
import { archiveGroupPage } from "./history";

/** Owned by the desktop server. A suspended webview cannot stop it or acknowledge a group. */
export class GroupArchive {
  async refresh(session: ServerSession | null, current: () => boolean): Promise<boolean> {
    if (!session) return true;
    const snapshot = await readContacts(session);
    if (snapshot.upstream.status !== "ok") return false;
    let healthy = true;
    for (const contact of snapshot.contacts) {
      if (contact.user.type !== 2) continue;
      const id = String(contact.user.id);
      const mid = getMessageId(contact.message);
      if (!/^[1-9]\d*$/.test(mid)) continue;
      if (!current()) return true;
      try {
        if (!await archiveGroupPage(session, id, BigInt(mid), contact.unread_count > 0)) healthy = false;
      } catch {
        healthy = false; // Keep this cursor and still give other groups a turn.
      }
    }
    return healthy;
  }
}

export function startGroupArchive(): void {
  const archive = new GroupArchive();
  const tick = async () => {
    let healthy = false;
    try {
      const session = getServerSession();
      healthy = await archive.refresh(session, () => getServerSession()?.accountId === session?.accountId);
    } catch { /* A failed contact refresh leaves the last successful baseline intact. */ }
    setTimeout(tick, healthy ? 4000 : 30_000).unref();
  };
  setTimeout(tick, 1000).unref();
}
