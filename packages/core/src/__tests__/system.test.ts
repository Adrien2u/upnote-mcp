import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const cp = vi.hoisted(() => ({ execFileSync: vi.fn() }));
vi.mock('child_process', async (orig) => ({ ...(await orig<typeof import('child_process')>()), ...cp }));

import { isUpNoteElevated, isUpNoteRunning } from '../app.js';
import { getNote, writeNoteContent } from '../db.js';
import { describeNote } from '../note-html.js';
import { timeoutMs, withEditLock } from '../storage.js';
import { readSyncRejections } from '../sync-log.js';
import { createTestDb, FAKE_NOTE_ID_1 } from './fixtures/db.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'upnote-sys-'));
  vi.stubEnv('UPNOTE_DATA_DIR', dir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('app state', () => {
  it('reads the process list', () => {
    cp.execFileSync.mockReturnValueOnce('UpNote.exe   28020 Console');
    expect(isUpNoteRunning()).toBe(true);
    cp.execFileSync.mockReturnValueOnce('INFO: No tasks are running');
    expect(isUpNoteRunning()).toBe(false);
  });
  it('runs Windows tools by full path, so a planted copy is never used', () => {
    cp.execFileSync.mockClear().mockReturnValue('0');
    isUpNoteRunning();
    isUpNoteElevated();
    for (const [exe] of cp.execFileSync.mock.calls) expect(exe).toMatch(/^[A-Z]:\\.*\\System32\\.*\.exe$/i);
  });
  it('treats a hidden path as elevated', () => {
    cp.execFileSync.mockReturnValueOnce('6\r\n');
    expect(isUpNoteElevated()).toBe(true);
    cp.execFileSync.mockReturnValueOnce('0\r\n');
    expect(isUpNoteElevated()).toBe(false);
  });
});

describe('withEditLock', () => {
  it('gives up with a clear message while another process holds the lock', async () => {
    vi.stubEnv('UPNOTE_LOCK_TIMEOUT_MS', '150');
    const other = new Database(join(dir, 'lock.sqlite3'));
    other.exec('BEGIN IMMEDIATE');
    const work = vi.fn(async () => 1);
    await expect(withEditLock(work)).rejects.toThrow(/still running/);
    expect(work).not.toHaveBeenCalled();
    other.close();
    await expect(withEditLock(work)).resolves.toBe(1);
  });
  it('frees the lock after a failure', async () => {
    await expect(withEditLock(async () => { throw new Error('x'); })).rejects.toThrow('x');
    await expect(withEditLock(async () => 2)).resolves.toBe(2);
  });
  it('ignores unusable timeout settings', () => {
    vi.stubEnv('X_MS', 'abc');
    expect(timeoutMs('X_MS', 5)).toBe(5);
  });
});

describe('database on disk', () => {
  beforeEach(async () => {
    vi.stubEnv('APPDATA', dir);
    mkdirSync(join(dir, 'UpNote'));
    const memory = createTestDb();
    await memory.backup(join(dir, 'UpNote', 'upnote.sqlite3'));
    memory.close();
  });

  it('reads from a private copy, removes it, and writes to the live file', () => {
    vi.stubEnv('TEMP', dir);
    vi.stubEnv('TMP', dir);
    const note = getNote(FAKE_NOTE_ID_1)!;
    expect(note.title).toBe('Meeting Notes');
    expect(writeNoteContent(note.id, describeNote('<h2>Changed</h2>'), note)).toBe(true);
    expect(getNote(FAKE_NOTE_ID_1)?.title).toBe('Changed');
    expect(readdirSync(dir).filter((f) => f.startsWith('upnote_read_'))).toEqual([]);
  });

  it('summarises refused saves from the log', () => {
    expect(readSyncRejections()).toBeNull();
    const log = new Database(join(dir, 'UpNote', 'logs.sqlite3'));
    log.exec(`CREATE TABLE logs (id INTEGER PRIMARY KEY, message TEXT);
      INSERT INTO logs (message) VALUES ('Dec 1 error: x permission-denied'), ('Dec 2 log: fine'), ('Dec 3 error: y permission-denied');`);
    log.close();
    expect(readSyncRejections()).toEqual({ count: 2, latest: 'Dec 3' });
  });
});
