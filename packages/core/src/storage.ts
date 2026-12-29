import Database from 'better-sqlite3';
import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import type { Note } from './types.js';

const BACKUPS_KEPT = 50;
const LOCK_POLL_MS = 100;

/** Read a positive millisecond setting from the environment. */
export function timeoutMs(name: string, fallback: number): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function getDataDir(): string {
  const local = process.env['LOCALAPPDATA'];
  const dir = process.env['UPNOTE_DATA_DIR'] ?? (local ? join(local, 'upnote-mcp') : undefined);
  if (!dir) throw new Error('LOCALAPPDATA environment variable not set');
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Save a note's full row before changing it, keeping the newest copies only. */
export function backupNote(note: Note): string {
  const dir = join(getDataDir(), 'backups');
  mkdirSync(dir, { recursive: true });
  const safeId = note.id.replace(/[^\w-]/g, '_');
  // Zero-padded so that sorting by name is sorting by age.
  const existing = readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  const stamp = String(Date.now()).padStart(15, '0');
  const sequence = String(existing.filter((f) => f.startsWith(stamp)).length).padStart(3, '0');
  const name = `${stamp}-${sequence}-${safeId}.json`;
  writeFileSync(join(dir, name), JSON.stringify(note, null, 2));
  for (const old of [...existing, name].slice(0, -BACKUPS_KEPT)) unlinkSync(join(dir, old));
  return join(dir, name);
}

/**
 * Let one change run at a time across all processes (an MCP gateway may start
 * one per call). A SQLite transaction is the lock, so Windows frees it even if
 * the holder crashes.
 */
export async function withEditLock<T>(work: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + timeoutMs('UPNOTE_LOCK_TIMEOUT_MS', 60_000);
  const lock = new Database(join(getDataDir(), 'lock.sqlite3'), { timeout: 0 });
  try {
    for (;;) {
      try {
        lock.exec('BEGIN IMMEDIATE');
        break;
      } catch (err) {
        if (!String((err as { code?: string }).code).startsWith('SQLITE_BUSY')) throw err;
        if (Date.now() > deadline) {
          throw new Error('Another UpNote change is still running. Nothing was changed; try again shortly.');
        }
        await sleep(LOCK_POLL_MS);
      }
    }
    return await work();
  } finally {
    lock.close();
  }
}
