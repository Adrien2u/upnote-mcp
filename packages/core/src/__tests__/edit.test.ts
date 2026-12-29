import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// A stand-in for the UpNote app: it reacts to links the way the real one was
// observed to, re-saving the row from SQLite and raising the revision.
const app = vi.hoisted(() => ({
  createNote: vi.fn(), moveToTrash: vi.fn(), restoreNote: vi.fn(), createNotebook: vi.fn(),
}));
const state = vi.hoisted(() => ({ isUpNoteRunning: vi.fn(() => true) }));
vi.mock('../writer.js', async (orig) => ({ ...(await orig<typeof import('../writer.js')>()), ...app }));
vi.mock('../app.js', () => state);

import { __setTestDb, getNote, notebookIdsOf } from '../db.js';
import { appendToNote, createNoteVerified, createNotebookVerified, editNote, moveNote, replaceInNote, trashNote } from '../edit.js';
import { createTestDb, FAKE_NOTEBOOK_ID_1 as NB1, FAKE_NOTEBOOK_ID_2 as NB2, FAKE_NOTE_ID_1 as N1, FAKE_NOTE_ID_2 as N2, FAKE_NOTE_ID_TRASHED } from './fixtures/db.js';

let db: Database.Database;
let dir: string;
let created = 0;
let uploads = 1000;

function useWorkingApp(): void {
  app.moveToTrash.mockImplementation((id: string) => {
    db.prepare('UPDATE notes SET trashed=1, synced=0, revision=COALESCE(revision,0)+1 WHERE id=?').run(id);
  });
  app.restoreNote.mockImplementation((id: string) => {
    db.prepare('UPDATE notes SET trashed=0, synced=1, syncedAt=?, revision=revision+1 WHERE id=?').run(++uploads, id);
  });
  app.createNote.mockImplementation((o: { title: string; text?: string; notebookTitle?: string }) => {
    const id = `new-${++created}`;
    db.prepare(`INSERT INTO notes (id,title,html,text,synced,trashed,deleted,revision,createdAt,updatedAt,syncedAt,pinned,bookmarked,isTemplate)
      VALUES (?,?,?,?,1,0,0,1,?,?,?,0,0,0)`)
      .run(id, o.title, `<h2>${o.title}</h2><div>${o.text ?? ''}</div>`, `${o.title}\n${o.text ?? ''}`, Date.now(), Date.now(), ++uploads);
    const nb = db.prepare('SELECT id FROM notebooks WHERE title=?').get(o.notebookTitle ?? null) as { id: string } | undefined;
    if (nb) {
      const ids = JSON.parse((db.prepare('SELECT content FROM lists WHERE id=?').get(`notebooks_${nb.id}`) as { content: string } | undefined)?.content ?? '[]');
      db.prepare('INSERT OR REPLACE INTO lists (id,content,deleted) VALUES (?,?,0)').run(`notebooks_${nb.id}`, JSON.stringify([...ids, id]));
    }
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'upnote-edit-'));
  vi.stubEnv('UPNOTE_DATA_DIR', dir);
  for (const n of ['APPEAR', 'SYNC', 'TRASH', 'RESTORE']) {
    vi.stubEnv(`UPNOTE_${n}_TIMEOUT_MS`, '60');
    vi.stubEnv(`UPNOTE_${n}_POLL_MS`, '5');
  }
  vi.stubEnv('UPNOTE_SETTLE_MS', '30');
  db = createTestDb();
  __setTestDb(db);
  db.prepare('UPDATE notes SET revision=3').run();
  Object.values(app).forEach((f) => f.mockReset());
  state.isUpNoteRunning.mockReturnValue(true);
  useWorkingApp();
});

afterEach(() => {
  __setTestDb(null);
  db.close();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('editNote', () => {
  it('has UpNote re-save the note, and reports it as synced with a higher revision', async () => {
    const r = await editNote(N1, 'New **text**');

    expect(r).toMatchObject({ noteId: N1, title: 'Meeting Notes', status: 'synced', revision: 5, warnings: [] });
    expect(getNote(N1)).toMatchObject({ trashed: 0, synced: 1, text: 'Meeting Notes\nNew text' });
  });

  it('does not duplicate the title when given back what upnote_get_note returned', async () => {
    await editNote(N1, '# Meeting Notes\n\nbody');
    expect(getNote(N1)!.html.match(/Meeting Notes/g)).toHaveLength(1);
  });

  it('backs up the original first', async () => {
    const before = getNote(N1)!.html;
    const r = await editNote(N1, 'x');
    expect(JSON.parse(readFileSync(r.backupPath!, 'utf-8')).html).toBe(before);
  });

  it('keeps only the newest 50 backups', async () => {
    for (let i = 0; i < 52; i++) await editNote(N1, `edit ${i}`);
    expect(readdirSync(join(dir, 'backups'))).toHaveLength(50);
  });

  it('reports an unconfirmed sync instead of claiming success', async () => {
    app.restoreNote.mockImplementation((id: string) => {
      db.prepare('UPDATE notes SET trashed=0, revision=revision+1 WHERE id=?').run(id);
    });
    expect((await editNote(N1, 'x')).status).toBe('saved-locally');
  });

  it('does not take a "synced" mark as an upload when the upload time is still the old one', async () => {
    db.prepare('UPDATE notes SET syncedAt=500 WHERE id=?').run(N1);
    app.restoreNote.mockImplementation((id: string) => {
      db.prepare('UPDATE notes SET trashed=0, synced=1, revision=revision+1 WHERE id=?').run(id);
    });
    expect((await editNote(N1, 'x')).status).toBe('saved-locally');
  });

  it('fails when the edit is undone moments after it was uploaded', async () => {
    const before = getNote(N1)!;
    app.restoreNote.mockImplementation((id: string) => {
      db.prepare('UPDATE notes SET trashed=0, synced=1, syncedAt=?, revision=revision+1 WHERE id=?').run(++uploads, id);
      setTimeout(() => db.prepare('UPDATE notes SET html=?, text=? WHERE id=?').run(before.html, before.text, id), 15);
    });
    await expect(editNote(N1, 'x')).rejects.toThrow(/different content/i);
  });

  it('puts the original back and fails when UpNote ignores the link', async () => {
    const before = getNote(N1)!.html;
    app.moveToTrash.mockImplementation(() => {});

    await expect(editNote(N1, 'x')).rejects.toThrow(/original.*put back/i);
    expect(getNote(N1)).toMatchObject({ html: before, synced: 1, trashed: 0 });
  });

  it('puts the original back when sending the link throws', async () => {
    const before = getNote(N1)!.html;
    app.moveToTrash.mockImplementation(() => { throw new Error('boom'); });

    await expect(editNote(N1, 'x')).rejects.toThrow(/boom/);
    expect(getNote(N1)!.html).toBe(before);
  });

  it('retries a failed restore, then says plainly that the note is in the Trash', async () => {
    app.restoreNote.mockImplementation(() => {});
    await expect(editNote(N1, 'x')).rejects.toThrow(/in UpNote's Trash.*backups/is);
    expect(app.restoreNote).toHaveBeenCalledTimes(3);
  });

  it('fails when UpNote ends up with different content', async () => {
    app.restoreNote.mockImplementation((id: string) => {
      db.prepare("UPDATE notes SET trashed=0, synced=1, revision=revision+1, html='<p>stale</p>', text='stale' WHERE id=?").run(id);
    });
    await expect(editNote(N1, 'x')).rejects.toThrow(/different content/i);
  });

  it('warns when the note loses its pin', async () => {
    db.prepare('UPDATE notes SET pinned=1 WHERE id=?').run(N1);
    app.restoreNote.mockImplementation((id: string) => {
      db.prepare('UPDATE notes SET trashed=0, synced=1, pinned=0, revision=revision+1 WHERE id=?').run(id);
    });
    expect((await editNote(N1, 'x')).warnings.join()).toMatch(/pinned/);
  });

  it.each([
    ['UpNote is closed', () => state.isUpNoteRunning.mockReturnValue(false), N1, {}, /not running/i],
    ['the note is missing', () => {}, 'nope', {}, /not found/i],
    ['the note is in the Trash', () => {}, FAKE_NOTE_ID_TRASHED, {}, /in the trash/i],
    ['the note changed since it was read', () => {}, N1, { expectedRevision: 2 }, /changed since/i],
    ['the note is shared', () => db.prepare('UPDATE notes SET shared=1 WHERE id=?').run(N1), N1, {}, /share link/i],
    ['an image would be lost', () => db.prepare(`UPDATE notes SET html='<h2>T</h2><img src="a">' WHERE id=?`).run(N1), N1, {}, /image.*allowLoss/is],
  ])('refuses and touches nothing when %s', async (_n, arrange, id, opts, message) => {
    arrange();
    const before = getNote(id)?.html;
    await expect(editNote(id, 'x', opts)).rejects.toThrow(message);
    expect(getNote(id)?.html).toBe(before);
    expect(app.moveToTrash).not.toHaveBeenCalled();
  });

  it('drops an image only when allowLoss is set', async () => {
    db.prepare(`UPDATE notes SET html='<h2>T</h2><img src="a">' WHERE id=?`).run(N1);
    await editNote(N1, 'x', { allowLoss: true });
    expect(getNote(N1)!.html).not.toContain('<img');
  });

  it('runs simultaneous edits one after another without losing either', async () => {
    await Promise.all([appendToNote(N1, 'first'), appendToNote(N1, 'second')]);
    expect(getNote(N1)!.text).toMatch(/first/);
    expect(getNote(N1)!.text).toMatch(/second/);
  });
});

describe('appendToNote and replaceInNote', () => {
  it('appends without touching existing HTML, images included', async () => {
    const html = '<h2>T</h2><img src="a"><p style="color:red">x</p>';
    db.prepare('UPDATE notes SET html=? WHERE id=?').run(html, N1);
    await appendToNote(N1, '- [ ] todo');
    expect(getNote(N1)!.html.startsWith(html)).toBe(true);
    expect(getNote(N1)!.html).toContain('data-checked="false"');
  });

  it('replaces one exact match', async () => {
    const r = await replaceInNote(N1, 'Q3 roadmap', 'Q4 plan');
    expect(r.replaced).toBe(1);
    expect(getNote(N1)!.html).toContain('<strong>Q4 plan</strong>');
  });

  it.each([
    ['nothing matches', 'zzz', 'a', false, /no match/i],
    ['several match', 'Item', 'a', false, /2 matches/i],
    ['the replacement has line breaks', 'Item A', 'a\nb', false, /line break/i],
  ])('refuses when %s', async (_n, find, to, all, message) => {
    await expect(replaceInNote(N1, find, to, { replaceAll: all })).rejects.toThrow(message);
    expect(app.moveToTrash).not.toHaveBeenCalled();
  });

  it('updates the title when the title line is replaced', async () => {
    await replaceInNote(N1, 'Meeting Notes', 'Renamed');
    expect(getNote(N1)!.title).toBe('Renamed');
  });
});

describe('trashNote', () => {
  it('confirms', async () => {
    await trashNote(N1);
    expect(getNote(N1)!.trashed).toBe(1);
  });
  it('fails when UpNote does not act', async () => {
    app.moveToTrash.mockImplementation(() => {});
    await expect(trashNote(N1)).rejects.toThrow(/could not confirm/i);
  });
  it('is a no-op for a note already there', async () => {
    await trashNote(FAKE_NOTE_ID_TRASHED);
    expect(app.moveToTrash).not.toHaveBeenCalled();
  });
});

describe('createNoteVerified', () => {
  it('passes the notebook by name, because UpNote makes a new notebook for an unknown one', async () => {
    const r = await createNoteVerified({ title: 'N', markdown: '# N\n\nhi', notebookId: NB2 });
    expect(app.createNote).toHaveBeenCalledWith(expect.objectContaining({ title: 'N', text: 'hi', notebookTitle: 'Personal' }));
    expect(r).toMatchObject({ status: 'synced', warnings: [] });
    expect(notebookIdsOf(r.noteId)).toEqual([NB2]);
  });

  it('refuses an unknown notebook or an ambiguous name before creating anything', async () => {
    await expect(createNoteVerified({ title: 'N', notebookId: 'nope' })).rejects.toThrow(/not found/i);
    db.prepare("UPDATE notebooks SET title='Personal'").run();
    await expect(createNoteVerified({ title: 'N', notebookId: NB2 })).rejects.toThrow(/more than one notebook/i);
    expect(app.createNote).not.toHaveBeenCalled();
  });

  it('fills in long notes after creating them', async () => {
    const r = await createNoteVerified({ title: 'Long', markdown: 'é'.repeat(20000) });
    expect(app.createNote).toHaveBeenCalledWith(expect.objectContaining({ text: undefined }));
    expect(getNote(r.noteId)!.text).toContain('é'.repeat(20000));
  });

  it('fails when the note never appears', async () => {
    app.createNote.mockImplementation(() => {});
    await expect(createNoteVerified({ title: 'N' })).rejects.toThrow(/before retrying/i);
  });

  it('warns when the notebook or content did not arrive', async () => {
    app.createNote.mockImplementation((o: { title: string }) => {
      db.prepare("INSERT INTO notes (id,title,html,text,synced,trashed,deleted,createdAt) VALUES ('bare',?,'','',0,0,0,?)").run(o.title, Date.now());
    });
    const r = await createNoteVerified({ title: 'N', markdown: 'hi', notebookId: NB2 });
    expect(r.status).toBe('saved-locally');
    expect(r.warnings.join(' ')).toMatch(/notebook.*content/is);
  });
});

describe('createNoteVerified, checking that the note really arrived', () => {
  // Seen live when UpNote woke up and uploaded the same new note twice.
  const markSyncedWithoutTime = () => db.prepare("UPDATE notes SET syncedAt=-1 WHERE id LIKE 'new-%'").run();
  const createLike = (after: (id: string) => void) => {
    const create = app.createNote.getMockImplementation()!;
    app.createNote.mockImplementation((o) => { create(o); after(`new-${created}`); });
  };

  it('has UpNote save the note again when it is marked synced without an upload time', async () => {
    createLike(markSyncedWithoutTime);
    const r = await createNoteVerified({ title: 'N', markdown: 'hi' });
    expect(app.restoreNote).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ status: 'synced', revision: 3, warnings: [] });
    expect(getNote(r.noteId)!.text).toBe('N\nhi');
  });

  it('does not save a note again when its upload time is there', async () => {
    await createNoteVerified({ title: 'N', markdown: 'hi' });
    expect(app.moveToTrash).not.toHaveBeenCalled();
  });

  it('keeps the note and says the upload is unconfirmed when saving again fails', async () => {
    createLike(markSyncedWithoutTime);
    app.moveToTrash.mockImplementation(() => {});
    const r = await createNoteVerified({ title: 'N', markdown: 'hi' });
    expect(r.status).toBe('saved-locally');
    expect(getNote(r.noteId)).toMatchObject({ trashed: 0, text: 'N\nhi' });
  });

  it('fails, naming the note, when it disappears moments after it was uploaded', async () => {
    createLike((id) => setTimeout(() => db.prepare('UPDATE notes SET deleted=1 WHERE id=?').run(id), 15));
    await expect(createNoteVerified({ title: 'N', markdown: 'hi' })).rejects.toThrow(/new-\d+.*disappeared/is);
  });

  it('names the first line that is missing from the saved note', async () => {
    createLike((id) => db.prepare("UPDATE notes SET text='N\nfirst line' WHERE id=?").run(id));
    const r = await createNoteVerified({ title: 'N', markdown: 'first line\n\n- second **line**\n- third' });
    expect(r.warnings.join()).toMatch(/2 line\(s\).*"second line"/);
  });

  it('accepts text that UpNote spaces differently', async () => {
    createLike((id) => db.prepare('UPDATE notes SET text=? WHERE id=?').run('N\na\nb\u00a0c\n1\n2', id));
    const r = await createNoteVerified({ title: 'N', markdown: '| a | b c |\n| --- | --- |\n| 1 | 2 |' });
    expect(r.warnings).toEqual([]);
  });

  it.each([
    ['text that looks like a tag', 'Use Vec<String> or <name> here', 'Use Vec<String> or <name> here'],
    ['a link that could run code', '[click](javascript:alert(1))', 'click'],
  ])('converts %s itself, because UpNote would drop or keep it unchecked', async (_name, markdown, visible) => {
    const r = await createNoteVerified({ title: 'N', markdown });
    expect(app.createNote).toHaveBeenCalledWith(expect.objectContaining({ text: undefined }));
    const saved = getNote(r.noteId)!;
    expect(saved.text).toBe(`N\n${visible}`);
    expect(saved.html).not.toMatch(/javascript:|<name>/i);
    expect(r.warnings).toEqual([]);
  });

  it('does not take the upload of the empty note as the upload of its content', async () => {
    app.restoreNote.mockImplementation((id: string) => {
      db.prepare('UPDATE notes SET trashed=0, synced=1, revision=revision+1 WHERE id=?').run(id);
    });
    expect((await createNoteVerified({ title: 'N', markdown: 'a <name> b' })).status).toBe('saved-locally');
  });

  it('says the note exists when its content could not be added, so it is not created twice', async () => {
    app.moveToTrash.mockImplementation(() => {});
    await expect(createNoteVerified({ title: 'N', markdown: 'a <name> b' })).rejects.toThrow(/new-\d+.*exists.*do not create it again/is);
  });

  it('lets UpNote convert code and safe tags', async () => {
    await createNoteVerified({ title: 'N', markdown: '`Vec<String>` and <u>this</u>\n\n```\n<b>\n```' });
    expect(app.createNote).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('Vec<String>') }));
  });
});

describe('createNotebookVerified', () => {
  it('confirms the notebook exists, and fails when it does not', async () => {
    await expect(createNotebookVerified('Fresh')).rejects.toThrow(/could not confirm/i);
    app.createNotebook.mockImplementation((t: string) => {
      db.prepare("INSERT INTO notebooks (id,title,deleted,inactive) VALUES ('nb-new',?,0,0)").run(t);
    });
    expect(await createNotebookVerified('Fresh')).toBe('nb-new');
    await expect(createNotebookVerified('Fresh')).rejects.toThrow(/already exists/i);
  });
});

describe('moveNote', () => {
  it('copies to the target, checks the copy, then trashes the original', async () => {
    const html = getNote(N1)!.html;
    const r = await moveNote(N1, NB2);
    expect(r.noteId).not.toBe(N1);
    expect(getNote(r.noteId)!.html).toBe(html);
    expect(notebookIdsOf(r.noteId)).toEqual([NB2]);
    expect(getNote(N1)!.trashed).toBe(1);
  });

  it('keeps the original when the copy cannot be confirmed in the notebook', async () => {
    app.createNote.mockImplementation((o: { title: string }) => {
      db.prepare("INSERT INTO notes (id,title,html,text,synced,trashed,deleted,createdAt,revision) VALUES ('stray',?,'','',1,0,0,?,1)").run(o.title, Date.now());
    });
    await expect(moveNote(N1, NB2)).rejects.toThrow(/original.*unchanged/i);
    expect(getNote(N1)!.trashed).toBe(0);
  });

  it('says the original is safe when filling the copy fails', async () => {
    app.restoreNote.mockImplementation(() => {});
    await expect(moveNote(N1, NB2)).rejects.toThrow(/original note is unchanged/i);
    expect(getNote(N1)!.trashed).toBe(0);
  });

  it.each([
    ['it holds an image', () => db.prepare(`UPDATE notes SET html='<img src="a">' WHERE id=?`).run(N1), /image/i],
    ['another note links to it', () => db.prepare('UPDATE notes SET html=? WHERE id=?').run(`<a href="upnote://x?noteId=${N1}">l</a>`, N2), /links? to/i],
    ['it is already there', () => {}, /already in/i],
  ])('refuses when %s', async (name, arrange, message) => {
    arrange();
    await expect(moveNote(N1, name.includes('already') ? NB1 : NB2)).rejects.toThrow(message);
    expect(app.createNote).not.toHaveBeenCalled();
  });
});

it('leaves no lock behind', async () => {
  await editNote(N1, 'x');
  await expect(editNote(N1, 'y')).resolves.toBeTruthy();
  expect(existsSync(join(dir, 'lock.sqlite3'))).toBe(true);
});
