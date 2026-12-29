import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import {
  __setTestDb,
  listNotebooks,
  listNotes,
  searchNotes,
  getNote,
  listTags,
  getBookmarked,
  listTemplates,
  writeNoteContent,
  insertNote,
  findRecentNoteByTitle,
  getFilters,
  notebookIdsOf,
  findNotesLinkingTo,
  countUnsyncedNotes,
  permanentlyDeleteNote,
} from '../db.js';
import {
  createTestDb,
  FAKE_NOTEBOOK_ID_1,
  FAKE_NOTEBOOK_ID_2,
  FAKE_NOTEBOOK_CHILD,
  FAKE_NOTE_ID_1,
  FAKE_NOTE_ID_2,
  FAKE_NOTE_ID_PINNED,
  FAKE_NOTE_ID_TEMPLATE,
  FAKE_NOTE_ID_TRASHED,
  FAKE_NOTE_ID_DELETED,
  FAKE_TAG_ID,
} from './fixtures/db.js';

let testDb: Database.Database;

beforeEach(() => {
  testDb = createTestDb();
  __setTestDb(testDb);
});

afterEach(() => {
  __setTestDb(null);
  testDb.close();
});

// ---------------------------------------------------------------------------
// listNotebooks
// ---------------------------------------------------------------------------
describe('listNotebooks', () => {
  it('returns all non-deleted non-inactive notebooks', () => {
    const nbs = listNotebooks();
    expect(nbs).toHaveLength(3);
  });

  it('includes note counts derived from notes JSON array', () => {
    const nb1 = listNotebooks().find((n) => n.id === FAKE_NOTEBOOK_ID_1)!;
    expect(nb1.noteCount).toBe(2);
  });

  it('includes childNotebooks array', () => {
    const nb1 = listNotebooks().find((n) => n.id === FAKE_NOTEBOOK_ID_1)!;
    expect(nb1.childNotebooks).toContain(FAKE_NOTEBOOK_CHILD);
  });

  it('returns empty childNotebooks for leaf notebooks', () => {
    const nb2 = listNotebooks().find((n) => n.id === FAKE_NOTEBOOK_ID_2)!;
    expect(nb2.childNotebooks).toHaveLength(0);
  });

  it('sorts notebooks alphabetically by title', () => {
    const titles = listNotebooks().map((n) => n.title);
    expect(titles).toEqual([...titles].sort());
  });
});

// ---------------------------------------------------------------------------
// listNotes
// ---------------------------------------------------------------------------
describe('listNotes', () => {
  it('returns all active non-trashed notes by default', () => {
    const notes = listNotes();
    expect(notes.length).toBeGreaterThanOrEqual(4);
    const ids = notes.map((n) => n.id);
    expect(ids).not.toContain(FAKE_NOTE_ID_TRASHED);
    expect(ids).not.toContain(FAKE_NOTE_ID_DELETED);
  });

  it('filters by notebookId', () => {
    const notes = listNotes({ notebookId: FAKE_NOTEBOOK_ID_1 });
    const ids = notes.map((n) => n.id);
    expect(ids).toContain(FAKE_NOTE_ID_1);
    expect(ids).toContain(FAKE_NOTE_ID_2);
    expect(ids).not.toContain(FAKE_NOTE_ID_PINNED);
  });

  it('returns empty array for non-existent notebookId', () => {
    expect(listNotes({ notebookId: 'does-not-exist' })).toHaveLength(0);
  });

  it('filters by tag name', () => {
    const notes = listNotes({ tag: 'work' });
    const ids = notes.map((n) => n.id);
    expect(ids).toContain(FAKE_NOTE_ID_1);
    expect(ids).toContain(FAKE_NOTE_ID_2);
  });

  it('returns empty array for non-existent tag', () => {
    expect(listNotes({ tag: 'nonexistent-tag' })).toHaveLength(0);
  });

  it('respects limit option', () => {
    expect(listNotes({ limit: 2 })).toHaveLength(2);
  });

  it('respects offset option', () => {
    const all = listNotes({ limit: 100 });
    const paged = listNotes({ limit: 100, offset: 1 });
    expect(paged).toHaveLength(all.length - 1);
  });

  it('orders by updatedAt descending', () => {
    const notes = listNotes();
    const times = notes.map((n) => n.updatedAt);
    expect(times).toEqual([...times].sort((a, b) => b - a));
  });

  it('includes expected fields on each note', () => {
    const note = listNotes()[0];
    expect(note).toHaveProperty('id');
    expect(note).toHaveProperty('title');
    expect(note).toHaveProperty('summary');
    expect(note).toHaveProperty('createdAt');
    expect(note).toHaveProperty('updatedAt');
    expect(note).toHaveProperty('bookmarked');
    expect(note).toHaveProperty('pinned');
    expect(note).toHaveProperty('isTemplate');
  });
});

// ---------------------------------------------------------------------------
// searchNotes
// ---------------------------------------------------------------------------
describe('searchNotes', () => {
  it('finds notes by title substring', () => {
    const results = searchNotes('Meeting');
    expect(results.map((n) => n.id)).toContain(FAKE_NOTE_ID_1);
  });

  it('finds notes by content text', () => {
    const results = searchNotes('roadmap');
    expect(results.map((n) => n.id)).toContain(FAKE_NOTE_ID_1);
  });

  it('returns empty array for no matches', () => {
    expect(searchNotes('zzz-no-match-zzz')).toHaveLength(0);
  });

  it('respects limit parameter', () => {
    const results = searchNotes('e', 1);
    expect(results).toHaveLength(1);
  });

  it('does not return trashed notes', () => {
    const results = searchNotes('Trashed');
    expect(results.map((n) => n.id)).not.toContain(FAKE_NOTE_ID_TRASHED);
  });

  it('does not return deleted notes', () => {
    const results = searchNotes('Deleted');
    expect(results.map((n) => n.id)).not.toContain(FAKE_NOTE_ID_DELETED);
  });

  it('is case-insensitive for ASCII', () => {
    const upper = searchNotes('MEETING');
    const lower = searchNotes('meeting');
    expect(upper.map((n) => n.id)).toEqual(expect.arrayContaining(lower.map((n) => n.id)));
  });
});

// ---------------------------------------------------------------------------
// getNote
// ---------------------------------------------------------------------------
describe('getNote', () => {
  it('returns full note by ID', () => {
    const note = getNote(FAKE_NOTE_ID_1);
    expect(note).not.toBeNull();
    expect(note!.id).toBe(FAKE_NOTE_ID_1);
    expect(note!.title).toBe('Meeting Notes');
  });

  it('returns html and text fields', () => {
    const note = getNote(FAKE_NOTE_ID_1)!;
    expect(note.html).toContain('<h1>');
    expect(note.text).toBeTruthy();
    expect(note.synced).toBeDefined();
  });

  it('returns null for non-existent note', () => {
    expect(getNote('does-not-exist')).toBeNull();
  });

  it('returns null for deleted notes', () => {
    expect(getNote(FAKE_NOTE_ID_DELETED)).toBeNull();
  });

  it('returns trashed notes (trashed is not filtered in getNote)', () => {
    const note = getNote(FAKE_NOTE_ID_TRASHED);
    expect(note).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// listTags
// ---------------------------------------------------------------------------
describe('listTags', () => {
  it('returns active tags', () => {
    const tags = listTags();
    expect(tags.length).toBeGreaterThanOrEqual(1);
  });

  it('includes correct note count', () => {
    const tag = listTags().find((t) => t.id === FAKE_TAG_ID)!;
    expect(tag.noteCount).toBe(2);
  });

  it('returns id, title, noteCount on each tag', () => {
    const tag = listTags()[0];
    expect(tag).toHaveProperty('id');
    expect(tag).toHaveProperty('title');
    expect(tag).toHaveProperty('noteCount');
  });
});

// ---------------------------------------------------------------------------
// getBookmarked
// ---------------------------------------------------------------------------
describe('getBookmarked', () => {
  it('returns bookmarked notes', () => {
    const ids = getBookmarked().map((n) => n.id);
    expect(ids).toContain(FAKE_NOTE_ID_2);
  });

  it('returns pinned notes', () => {
    const ids = getBookmarked().map((n) => n.id);
    expect(ids).toContain(FAKE_NOTE_ID_PINNED);
  });

  it('excludes non-bookmarked non-pinned notes', () => {
    const ids = getBookmarked().map((n) => n.id);
    expect(ids).not.toContain(FAKE_NOTE_ID_1);
  });

  it('excludes trashed and deleted notes', () => {
    const ids = getBookmarked().map((n) => n.id);
    expect(ids).not.toContain(FAKE_NOTE_ID_TRASHED);
    expect(ids).not.toContain(FAKE_NOTE_ID_DELETED);
  });
});

// ---------------------------------------------------------------------------
// listTemplates
// ---------------------------------------------------------------------------
describe('listTemplates', () => {
  it('returns only template notes', () => {
    const ids = listTemplates().map((n) => n.id);
    expect(ids).toContain(FAKE_NOTE_ID_TEMPLATE);
  });

  it('does not return regular notes', () => {
    const ids = listTemplates().map((n) => n.id);
    expect(ids).not.toContain(FAKE_NOTE_ID_1);
  });

  it('isTemplate flag is 1 on all returned notes', () => {
    expect(listTemplates().every((t) => t.isTemplate === 1)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// writeNoteContent
// ---------------------------------------------------------------------------
describe('writeNoteContent', () => {
  const content = { html: '<h2>T</h2><p>x</p>', text: 'T\nx', title: 'T', summary: null, hasTodo: 0 };
  const row = (id: string) => testDb.prepare('SELECT * FROM notes WHERE id=?').get(id) as Record<string, unknown>;
  const asRead = (id: string) => ({ html: row(id).html as string, revision: row(id).revision as number | null });

  it('writes the content, marks it unsynced and leaves other fields alone', () => {
    const before = row(FAKE_NOTE_ID_1);
    expect(writeNoteContent(FAKE_NOTE_ID_1, content, asRead(FAKE_NOTE_ID_1))).toBe(true);
    expect(row(FAKE_NOTE_ID_1)).toEqual({ ...before, ...content, synced: 0 });
  });

  it.each([
    ['the HTML differs from what was read', { html: '<p>other</p>', revision: null }],
    ['the revision differs from what was read', { html: undefined, revision: 9 }],
  ])('changes nothing when %s', (_name, over) => {
    const before = row(FAKE_NOTE_ID_1);
    const expected = { html: over.html ?? (before.html as string), revision: over.revision };
    expect(writeNoteContent(FAKE_NOTE_ID_1, content, expected)).toBe(false);
    expect(row(FAKE_NOTE_ID_1)).toEqual(before);
  });

  it('changes nothing for missing, trashed or deleted notes', () => {
    expect(writeNoteContent('does-not-exist', content, { html: '', revision: null })).toBe(false);
    expect(writeNoteContent(FAKE_NOTE_ID_TRASHED, content, asRead(FAKE_NOTE_ID_TRASHED))).toBe(false);
    expect(writeNoteContent(FAKE_NOTE_ID_DELETED, content, asRead(FAKE_NOTE_ID_DELETED))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// insertNote
// ---------------------------------------------------------------------------
describe('insertNote', () => {
  it('inserts a note and returns a UUID string id', () => {
    const id = insertNote({ html: '<p>Hi</p>', text: 'Hi', title: 'New Note', summary: 'Hi' });
    expect(typeof id).toBe('string');
    expect(id.length).toBeGreaterThan(10);
  });

  it('note is retrievable via getNote after insert', () => {
    const id = insertNote({ html: '<p>Hello</p>', text: 'Hello', title: 'Inserted', summary: null });
    const note = getNote(id);
    expect(note).not.toBeNull();
    expect(note!.title).toBe('Inserted');
    expect(note!.html).toBe('<p>Hello</p>');
  });

  it('sets synced=0 on inserted note', () => {
    const id = insertNote({ html: '<p>x</p>', text: 'x', title: 'T', summary: null });
    const row = testDb.prepare('SELECT synced FROM notes WHERE id=?').get(id) as { synced: number };
    expect(row.synced).toBe(0);
  });

  it('sets deleted=0 and trashed=0', () => {
    const id = insertNote({ html: '<p>x</p>', text: 'x', title: 'T', summary: null });
    const row = testDb.prepare('SELECT deleted, trashed FROM notes WHERE id=?').get(id) as { deleted: number; trashed: number };
    expect(row.deleted).toBe(0);
    expect(row.trashed).toBe(0);
  });

  it('sets createdAt and updatedAt to current time', () => {
    const before = Date.now();
    const id = insertNote({ html: '<p>x</p>', text: 'x', title: 'T', summary: null });
    const after = Date.now();
    const row = testDb.prepare('SELECT createdAt, updatedAt FROM notes WHERE id=?').get(id) as { createdAt: number; updatedAt: number };
    expect(row.createdAt).toBeGreaterThanOrEqual(before);
    expect(row.createdAt).toBeLessThanOrEqual(after);
    expect(row.updatedAt).toBe(row.createdAt);
  });

  it('each call returns a unique id', () => {
    const id1 = insertNote({ html: '<p>a</p>', text: 'a', title: 'A', summary: null });
    const id2 = insertNote({ html: '<p>b</p>', text: 'b', title: 'B', summary: null });
    expect(id1).not.toBe(id2);
  });
});

// ---------------------------------------------------------------------------
// findRecentNoteByTitle
// ---------------------------------------------------------------------------
describe('findRecentNoteByTitle', () => {
  it('finds a note created after the since timestamp', () => {
    const before = Date.now() - 1;
    const id = insertNote({ html: '<p>x</p>', text: 'x', title: 'Unique Title XYZ', summary: null });
    const found = findRecentNoteByTitle('Unique Title XYZ', before);
    expect(found).toBe(id);
  });

  it('returns null when no note with that title exists', () => {
    const result = findRecentNoteByTitle('Nonexistent Title 99999', Date.now() - 10000);
    expect(result).toBeNull();
  });

  it('returns null when note exists but was created before since', () => {
    // FAKE_NOTE_ID_1 title is "Meeting Notes", created at now - 5000
    const result = findRecentNoteByTitle('Meeting Notes', Date.now());
    expect(result).toBeNull();
  });

  it('returns the most recently created note when duplicates exist', () => {
    const since = Date.now() - 1;
    insertNote({ html: '<p>first</p>', text: 'first', title: 'Duplicate Title', summary: null });
    // Small delay via busy loop to ensure different timestamps
    const id2 = insertNote({ html: '<p>second</p>', text: 'second', title: 'Duplicate Title', summary: null });
    // Update the second note's createdAt to be strictly newer
    testDb.prepare('UPDATE notes SET createdAt=? WHERE id=?').run(Date.now() + 100, id2);
    const found = findRecentNoteByTitle('Duplicate Title', since);
    expect(found).toBe(id2);
  });

  it('returns null for deleted notes', () => {
    const since = Date.now() - 1;
    const id = insertNote({ html: '<p>x</p>', text: 'x', title: 'Soon Deleted', summary: null });
    testDb.prepare('UPDATE notes SET deleted=1 WHERE id=?').run(id);
    expect(findRecentNoteByTitle('Soon Deleted', since)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// notebook membership from UpNote's lists table
// ---------------------------------------------------------------------------
describe('notebook membership', () => {
  const setList = (notebookId: string, ids: string[], deleted = 0) =>
    testDb.prepare('INSERT INTO lists (id, content, deleted) VALUES (?,?,?)').run(`notebooks_${notebookId}`, JSON.stringify(ids), deleted);

  it('prefers the lists row over the outdated notebooks.notes column', () => {
    setList(FAKE_NOTEBOOK_ID_1, [FAKE_NOTE_ID_1, FAKE_NOTE_ID_2, FAKE_NOTE_ID_PINNED]);
    expect(listNotebooks().find((n) => n.id === FAKE_NOTEBOOK_ID_1)!.noteCount).toBe(3);
    expect(listNotes({ notebookId: FAKE_NOTEBOOK_ID_1 }).map((n) => n.id)).toContain(FAKE_NOTE_ID_PINNED);
    expect(notebookIdsOf(FAKE_NOTE_ID_PINNED).sort()).toEqual([FAKE_NOTEBOOK_ID_1, FAKE_NOTEBOOK_ID_2]);
  });

  it('honours an empty lists row, and falls back only when there is none', () => {
    setList(FAKE_NOTEBOOK_ID_1, []);
    expect(listNotes({ notebookId: FAKE_NOTEBOOK_ID_1 })).toEqual([]);
    expect(listNotes({ notebookId: FAKE_NOTEBOOK_ID_2 })).toHaveLength(1);
  });

  it('does not count trashed or deleted notes', () => {
    setList(FAKE_NOTEBOOK_ID_1, [FAKE_NOTE_ID_1, FAKE_NOTE_ID_TRASHED, FAKE_NOTE_ID_DELETED]);
    expect(listNotebooks().find((n) => n.id === FAKE_NOTEBOOK_ID_1)!.noteCount).toBe(1);
  });

  it('still works on databases without a lists table', () => {
    testDb.exec('DROP TABLE lists');
    expect(notebookIdsOf(FAKE_NOTE_ID_1)).toEqual([FAKE_NOTEBOOK_ID_1]);
  });

  it('handles notebooks holding more notes than SQLite allows as parameters', () => {
    setList(FAKE_NOTEBOOK_ID_1, [FAKE_NOTE_ID_1, ...Array.from({ length: 40000 }, (_, i) => `gone-${i}`)]);
    expect(listNotes({ notebookId: FAKE_NOTEBOOK_ID_1 })).toHaveLength(1);
  });
});

describe('tags and links in note text', () => {
  it('finds tags that exist only as links in notes', () => {
    testDb.prepare('UPDATE notes SET html=? WHERE id=?')
      .run('<a href="upnote://x-callback-url/tag/view?tag=big%20idea">#big idea</a>', FAKE_NOTE_ID_PINNED);
    expect(listTags()).toContainEqual({ id: 'big idea', title: 'big idea', noteCount: 1 });
    expect(listNotes({ tag: 'big idea' }).map((n) => n.id)).toEqual([FAKE_NOTE_ID_PINNED]);
  });

  it('tolerates a tag that is not valid URL encoding', () => {
    testDb.prepare('UPDATE notes SET html=? WHERE id=?')
      .run('<a href="upnote://x-callback-url/tag/view?tag=100%">#100%</a>', FAKE_NOTE_ID_1);
    expect(listTags().map((t) => t.title)).toContain('100%');
  });

  it('finds other notes that link to a note, and counts unsynced ones', () => {
    testDb.prepare('UPDATE notes SET html=?, synced=0 WHERE id=?').run(`<a data-note-id="${FAKE_NOTE_ID_1}">x</a>`, FAKE_NOTE_ID_2);
    expect(findNotesLinkingTo(FAKE_NOTE_ID_1)).toEqual([FAKE_NOTE_ID_2]);
    expect(countUnsyncedNotes()).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// permanentlyDeleteNote
// ---------------------------------------------------------------------------
describe('permanentlyDeleteNote', () => {
  it('sets deleted=1 on a trashed note', () => {
    permanentlyDeleteNote(FAKE_NOTE_ID_TRASHED);
    const row = testDb.prepare('SELECT deleted FROM notes WHERE id=?').get(FAKE_NOTE_ID_TRASHED) as { deleted: number };
    expect(row.deleted).toBe(1);
  });

  it('sets synced=0 on the deleted note', () => {
    permanentlyDeleteNote(FAKE_NOTE_ID_TRASHED);
    const row = testDb.prepare('SELECT synced FROM notes WHERE id=?').get(FAKE_NOTE_ID_TRASHED) as { synced: number };
    expect(row.synced).toBe(0);
  });

  it('raises the revision, without which UpNote drops the change', () => {
    testDb.prepare('UPDATE notes SET revision=4 WHERE id=?').run(FAKE_NOTE_ID_TRASHED);
    permanentlyDeleteNote(FAKE_NOTE_ID_TRASHED);
    expect(testDb.prepare('SELECT revision FROM notes WHERE id=?').get(FAKE_NOTE_ID_TRASHED)).toEqual({ revision: 5 });
  });

  it('throws if note is not in trash (active note)', () => {
    expect(() => permanentlyDeleteNote(FAKE_NOTE_ID_1)).toThrow();
  });

  it('throws if note does not exist', () => {
    expect(() => permanentlyDeleteNote('note-does-not-exist')).toThrow();
  });
});

// ---------------------------------------------------------------------------
// getFilters
// ---------------------------------------------------------------------------
describe('getFilters', () => {
  it('returns active filters', () => {
    expect(getFilters().length).toBeGreaterThanOrEqual(2);
  });

  it('includes filterType field on each filter', () => {
    const types = getFilters().map((f) => f.filterType);
    expect(types).toContain('today');
    expect(types).toContain('search');
  });
});
