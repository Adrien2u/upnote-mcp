import Database from 'better-sqlite3';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'fs';
import { randomUUID } from 'crypto';
import { tmpdir } from 'os';
import { join } from 'path';
import { getDbPath, assertSchemaCompatible, warnUnknownDataVersion } from './paths.js';
import type { Note, Notebook, Tag, Filter, NoteSummary, NotebookSummary, TagSummary, NoteContent, NoteUpdate } from './types.js';

const COPY_ATTEMPTS = 3;

// Injected by tests — bypasses file-copy and the schema capability check
let _testDb: Database.Database | null = null;

export function __setTestDb(db: Database.Database | null): void {
  _testDb = db;
}

export function withDb<T>(fn: (db: Database.Database) => T): T {
  if (_testDb) return fn(_testDb);
  warnUnknownDataVersion();
  for (let attempt = 1; ; attempt++) {
    try {
      return readCopy(fn);
    } catch (err) {
      // UpNote may save while the files are being copied, leaving a torn copy.
      const torn = /^SQLITE_(CORRUPT|NOTADB|IOERR)/.test(String((err as { code?: string }).code));
      if (!torn || attempt >= COPY_ATTEMPTS) throw err;
    }
  }
}

function readCopy<T>(fn: (db: Database.Database) => T): T {
  const src = getDbPath();
  // A folder per read: calls run in parallel and must never share files.
  const dir = mkdtempSync(join(tmpdir(), 'upnote_read_'));
  let db: Database.Database | null = null;
  try {
    const tmp = join(dir, 'upnote.sqlite3');
    for (const suffix of ['', '-wal', '-shm']) {
      if (existsSync(src + suffix)) copyFileSync(src + suffix, tmp + suffix);
    }
    db = new Database(tmp, { readonly: true });
    assertSchemaCompatible(db);
    return fn(db);
  } finally {
    db?.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort: Windows clears temp files */ }
  }
}

/** Run a write against UpNote's live database. */
function withWritableDb<T>(fn: (db: Database.Database) => T): T {
  if (_testDb) return fn(_testDb);
  warnUnknownDataVersion();
  const db = new Database(getDbPath());
  try {
    assertSchemaCompatible(db);
    return fn(db);
  } finally {
    db.close();
  }
}

const parseIds = (json: string | null | undefined): string[] => (json ? (JSON.parse(json) as string[]) : []);

/**
 * Note IDs per notebook. UpNote keeps these in `lists` rows named
 * `notebooks_<id>`; the older `notebooks.notes` column is no longer updated and
 * only counts for a notebook that has no such row.
 */
function readNotebookNotes(db: Database.Database): Map<string, string[]> {
  const byNotebook = new Map<string, string[]>();
  for (const nb of db.prepare(`SELECT id, notes FROM notebooks WHERE deleted=0`).all() as Array<{ id: string; notes: string | null }>) {
    byNotebook.set(nb.id, parseIds(nb.notes));
  }
  if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='lists'`).get()) return byNotebook;
  const lists = db.prepare(
    `SELECT id, content FROM lists WHERE substr(id, 1, 10)='notebooks_' AND COALESCE(deleted, 0)=0`
  ).all() as Array<{ id: string; content: string | null }>;
  for (const list of lists) {
    const notebookId = list.id.slice('notebooks_'.length);
    if (byNotebook.has(notebookId)) byNotebook.set(notebookId, parseIds(list.content));
  }
  return byNotebook;
}

export function notebookIdsOf(noteId: string): string[] {
  return withDb((db) => [...readNotebookNotes(db)].filter(([, ids]) => ids.includes(noteId)).map(([id]) => id));
}

export function findNotebookIdByTitle(title: string): string | null {
  return listNotebooks().find((n) => n.title === title)?.id ?? null;
}

/** Tags with their note IDs: links in note text, plus any rows in the `tags` table. */
function readTags(db: Database.Database): Map<string, { id: string; noteIds: Set<string> }> {
  const tags = new Map<string, { id: string; noteIds: Set<string> }>();
  const rows = db.prepare(`SELECT id, title, notes FROM tags WHERE deleted=0`).all() as Array<{ id: string; title: string; notes: string | null }>;
  for (const row of rows) tags.set(row.title, { id: row.id, noteIds: new Set(parseIds(row.notes)) });

  const tagged = db.prepare(
    `SELECT id, html FROM notes WHERE deleted=0 AND trashed=0 AND html LIKE '%x-callback-url/tag/view%'`
  ).all() as Array<{ id: string; html: string }>;
  for (const note of tagged) {
    for (const [, encoded] of note.html.matchAll(/x-callback-url\/tag\/view\?tag=([^"&]+)/g)) {
      const name = decodeTag(encoded);
      const tag = tags.get(name) ?? { id: name, noteIds: new Set<string>() };
      tag.noteIds.add(note.id);
      tags.set(name, tag);
    }
  }
  return tags;
}

function decodeTag(encoded: string): string {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return encoded; // A bare % in a tag name is not valid encoding.
  }
}

export function listNotebooks(): NotebookSummary[] {
  return withDb((db) => {
    const rows = db.prepare(
      `SELECT id, title, childNotebooks FROM notebooks WHERE deleted=0 AND inactive=0 ORDER BY title`
    ).all() as Array<{ id: string; title: string; childNotebooks: string | null }>;
    const members = readNotebookNotes(db);
    const live = new Set(
      (db.prepare(`SELECT id FROM notes WHERE deleted=0 AND trashed=0`).all() as Array<{ id: string }>).map((n) => n.id)
    );

    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      noteCount: (members.get(r.id) ?? []).filter((id) => live.has(id)).length,
      childNotebooks: parseIds(r.childNotebooks),
    }));
  });
}

export function listNotes(opts: { notebookId?: string; tag?: string; limit?: number; offset?: number } = {}): NoteSummary[] {
  return withDb((db) => {
    const inNotebook = opts.notebookId ? readNotebookNotes(db).get(opts.notebookId) ?? [] : null;
    const withTag = opts.tag ? readTags(db).get(opts.tag)?.noteIds ?? new Set<string>() : null;
    const ids = inNotebook && withTag ? inNotebook.filter((id) => withTag.has(id)) : inNotebook ?? (withTag && [...withTag]);

    return db.prepare(
      `SELECT id, title, summary, createdAt, updatedAt, bookmarked, pinned, isTemplate, trashed
       FROM notes WHERE deleted=0 AND trashed=0 AND (@ids IS NULL OR id IN (SELECT value FROM json_each(@ids)))
       ORDER BY updatedAt DESC LIMIT @limit OFFSET @offset`
    ).all({ ids: ids && JSON.stringify(ids), limit: opts.limit ?? 100, offset: opts.offset ?? 0 }) as NoteSummary[];
  });
}

export function searchNotes(query: string, limit = 20): NoteSummary[] {
  return withDb((db) => {
    const q = `%${query}%`;
    return db.prepare(
      `SELECT id, title, summary, createdAt, updatedAt, bookmarked, pinned, isTemplate, trashed
       FROM notes WHERE deleted=0 AND trashed=0 AND (title LIKE ? OR text LIKE ?)
       ORDER BY updatedAt DESC LIMIT ?`
    ).all(q, q, limit) as NoteSummary[];
  });
}

export function getNote(noteId: string): Note | null {
  return withDb((db) => {
    return (db.prepare(`SELECT * FROM notes WHERE id=? AND deleted=0`).get(noteId) as Note | undefined) ?? null;
  });
}

export function listTags(): TagSummary[] {
  return withDb((db) =>
    [...readTags(db)]
      .map(([title, tag]) => ({ id: tag.id, title, noteCount: tag.noteIds.size }))
      .sort((a, b) => a.title.localeCompare(b.title))
  );
}

/** Other live notes whose text links to this one. */
export function findNotesLinkingTo(noteId: string): string[] {
  return withDb((db) =>
    (db.prepare(`SELECT id FROM notes WHERE deleted=0 AND trashed=0 AND id<>? AND instr(html, ?) > 0`)
      .all(noteId, noteId) as Array<{ id: string }>).map((n) => n.id)
  );
}

export function countUnsyncedNotes(): number {
  return withDb((db) => (db.prepare(`SELECT COUNT(*) AS n FROM notes WHERE synced=0`).get() as { n: number }).n);
}

export function getBookmarked(): NoteSummary[] {
  return withDb((db) => {
    return db.prepare(
      `SELECT id, title, summary, createdAt, updatedAt, bookmarked, pinned, isTemplate, trashed
       FROM notes WHERE deleted=0 AND trashed=0 AND (bookmarked=1 OR pinned=1)
       ORDER BY updatedAt DESC`
    ).all() as NoteSummary[];
  });
}

export function listTemplates(): NoteSummary[] {
  return withDb((db) => {
    return db.prepare(
      `SELECT id, title, summary, createdAt, updatedAt, bookmarked, pinned, isTemplate, trashed
       FROM notes WHERE deleted=0 AND isTemplate=1
       ORDER BY title`
    ).all() as NoteSummary[];
  });
}

/**
 * Write a note's content, but only if it is still exactly what the caller read
 * and is not in the Trash. Returns false, changing nothing, otherwise.
 * UpNote does not pick this up by itself: use the functions in edit.ts.
 */
export function writeNoteContent(
  noteId: string, content: NoteContent, expected: { html: string; revision: number | null }, synced = 0
): boolean {
  return withWritableDb((db) => db.prepare(
    `UPDATE notes SET html=?, text=?, title=?, summary=?, hasTodo=?, synced=?
     WHERE id=? AND deleted=0 AND trashed=0 AND html IS ? AND revision IS ?`
  ).run(
    content.html, content.text, content.title, content.summary, content.hasTodo, synced,
    noteId, expected.html, expected.revision
  ).changes === 1);
}

export function insertNote(fields: NoteUpdate): string {
  const id = randomUUID();
  const now = Date.now();

  const doInsert = (db: Database.Database) => {
    db.prepare(
      `INSERT INTO notes (id, title, html, text, summary, synced, deleted, trashed, revision, createdAt, updatedAt)
       VALUES (?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?)`
    ).run(id, fields.title, fields.html, fields.text, fields.summary, now, now);
  };

  if (_testDb) {
    doInsert(_testDb);
    return id;
  }
  warnUnknownDataVersion();
  const db = new Database(getDbPath());
  try {
    assertSchemaCompatible(db);
    doInsert(db);
  } finally {
    db.close();
  }
  return id;
}

export function findRecentNoteByTitle(title: string, since: number): string | null {
  return withDb((db) => {
    const row = db.prepare(
      `SELECT id FROM notes WHERE title=? AND deleted=0 AND createdAt>? ORDER BY createdAt DESC LIMIT 1`
    ).get(title, since) as { id: string } | undefined;
    return row?.id ?? null;
  });
}

export function getFilters(): Filter[] {
  return withDb((db) => {
    return db.prepare(`SELECT * FROM filters WHERE deleted=0`).all() as Filter[];
  });
}

/**
 * Mark a trashed note as deleted. UpNote has no link for this; it uploads the
 * change the next time it starts, which needs the higher revision.
 */
export function permanentlyDeleteNote(noteId: string): void {
  const changes = withWritableDb((db) => db.prepare(
    `UPDATE notes SET deleted=1, synced=0, updatedAt=?, revision=COALESCE(revision, 0)+1
     WHERE id=? AND trashed=1 AND deleted=0`
  ).run(Date.now(), noteId).changes);
  if (changes === 0) throw new Error(`Note not found in trash: ${noteId}`);
}
