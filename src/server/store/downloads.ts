import { getDatabase, resolveDatabasePath, runInTransaction } from "./db";
import { storeGlobals } from "./globals";

export interface DownloadedFileRecord {
  messageId: string;
  attachmentUrl: string;
  localPath: string;
  filename: string;
  byteLength: number;
  contentType: string;
  savedAt: number;
}

interface DownloadedFileRow {
  message_id: string;
  attachment_url: string;
  local_path: string;
  filename: string;
  byte_length: number | bigint;
  content_type: string;
  saved_at: number | bigint;
}

function fromRow(row: DownloadedFileRow): DownloadedFileRecord {
  return {
    messageId: row.message_id,
    attachmentUrl: row.attachment_url,
    localPath: row.local_path,
    filename: row.filename,
    byteLength: Number(row.byte_length),
    contentType: row.content_type,
    savedAt: Number(row.saved_at),
  };
}

function downloadKey(messageId: string, attachmentUrl: string): string {
  return JSON.stringify([resolveDatabasePath(), messageId, attachmentUrl]);
}

export function getDownloadedFile(
  messageId: string,
  attachmentUrl: string
): DownloadedFileRecord | null {
  const row = getDatabase().prepare(`
    select message_id, attachment_url, local_path, filename, byte_length, content_type, saved_at
    from downloaded_files
    where message_id = ? and attachment_url = ?
  `).get(messageId, attachmentUrl) as DownloadedFileRow | undefined;
  const pending = storeGlobals().pendingDownloadDeletes;
  if (pending?.size) {
    const key = downloadKey(messageId, attachmentUrl);
    const rejected = pending.get(key);
    if (row && rejected && row.local_path === rejected.localPath && Number(row.saved_at) === rejected.savedAt) {
      // Retry before returning any result. If still locked, propagate the error
      // instead of treating the rejected download as a successful cache hit.
      deleteDownloadedFile(fromRow(row));
      return null;
    }
    pending.delete(key);
  }
  return row ? fromRow(row) : null;
}

export function upsertDownloadedFile(record: DownloadedFileRecord, owner?: string): void {
  runInTransaction(() => {
    const db = getDatabase();
    db.prepare(`
    insert into downloaded_files (
      message_id, attachment_url, local_path, filename, byte_length, content_type, saved_at
    ) values (?, ?, ?, ?, ?, ?, ?)
    on conflict (message_id, attachment_url) do update set
      local_path = excluded.local_path,
      filename = excluded.filename,
      byte_length = excluded.byte_length,
      content_type = excluded.content_type,
      saved_at = excluded.saved_at
  `).run(
      record.messageId,
      record.attachmentUrl,
      record.localPath,
      record.filename,
      record.byteLength,
      record.contentType,
      record.savedAt
    );
    db.prepare("delete from backup_download_owners where message_id=? and attachment_url=?")
      .run(record.messageId, record.attachmentUrl);
    if (owner) db.prepare("insert into backup_download_owners values (?,?,?)")
      .run(record.messageId, record.attachmentUrl, owner);
  });
}

/** A stale observation must not invalidate a later retry for the same attachment. */
export function deleteDownloadedFile(record: DownloadedFileRecord): void {
  const pending = storeGlobals().pendingDownloadDeletes ??= new Map();
  const key = downloadKey(record.messageId, record.attachmentUrl);
  pending.set(key, { localPath: record.localPath, savedAt: record.savedAt });
  getDatabase().prepare(`
    delete from downloaded_files
    where message_id = ? and attachment_url = ? and local_path = ? and saved_at = ?
  `).run(record.messageId, record.attachmentUrl, record.localPath, record.savedAt);
  pending.delete(key);
}
