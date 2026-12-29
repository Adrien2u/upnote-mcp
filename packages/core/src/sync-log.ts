import Database from 'better-sqlite3';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { getDbPath } from './paths.js';

export interface SyncRejections {
  count: number;
  /** When the newest one happened, as UpNote wrote it. */
  latest: string | null;
}

/** Saves that UpNote's server refused, from UpNote's own log. Null when there is no log. */
export function readSyncRejections(logPath = join(dirname(getDbPath()), 'logs.sqlite3')): SyncRejections | null {
  if (!existsSync(logPath)) return null;
  const dir = mkdtempSync(join(tmpdir(), 'upnote_logs_'));
  let db: Database.Database | null = null;
  try {
    const tmp = join(dir, 'logs.sqlite3');
    for (const suffix of ['', '-wal', '-shm']) {
      if (existsSync(logPath + suffix)) copyFileSync(logPath + suffix, tmp + suffix);
    }
    db = new Database(tmp, { readonly: true });
    const rows = db.prepare(
      `SELECT message FROM logs WHERE message LIKE '%permission-denied%' ORDER BY id DESC`
    ).all() as Array<{ message: string }>;
    return { count: rows.length, latest: rows[0]?.message.split(/ (?:error|log|warn):/)[0].slice(0, 80) ?? null };
  } finally {
    db?.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort: Windows clears temp files */ }
  }
}
