import { isUpNoteRunning } from './app.js';
import {
  findNotebookIdByTitle, findNotesLinkingTo, findRecentNoteByTitle, getNote, listNotebooks, notebookIdsOf, writeNoteContent,
} from './db.js';
import { markdownToHtml } from './html.js';
import {
  buildNoteHtml, describeNote, findContentLoss, hasTextColors, replaceTextInHtml, stripLeadingTitle,
} from './note-html.js';
import { backupNote, sleep, timeoutMs, withEditLock } from './storage.js';
import type { Note, NoteContent } from './types.js';
import { createNote, createNotebook, moveToTrash, restoreNote } from './writer.js';

const RESTORE_ATTEMPTS = 3;
/** Longest encoded body sent in a link. Windows cuts command lines at 32,767 characters. */
const MAX_LINK_TEXT = 28_000;

const LINK_HINT =
  'Check that UpNote is running and responding. If it runs as administrator it ignores links from normal ' +
  'programs: quit it and reopen it normally.';

/** `synced`: UpNote uploaded it. `saved-locally`: UpNote has it, but no upload was seen in time. */
export type SaveStatus = 'synced' | 'saved-locally';

export interface SaveResult {
  noteId: string;
  title: string;
  status: SaveStatus;
  revision: number | null;
  warnings: string[];
  /** Copy of the note as it was before the change. */
  backupPath?: string;
}

export interface EditOptions {
  /** Refuse if the note's revision is no longer this one. */
  expectedRevision?: number;
  /** Allow a whole-note rewrite to delete images, attachments and formulas. */
  allowLoss?: boolean;
}

type Phase = 'APPEAR' | 'TRASH' | 'RESTORE' | 'SYNC';
const PHASE_TIMEOUTS: Record<Phase, number> = { APPEAR: 8000, TRASH: 6000, RESTORE: 5000, SYNC: 10_000 };

async function waitUntil(phase: Phase, check: () => boolean): Promise<boolean> {
  const poll = timeoutMs(`UPNOTE_${phase}_POLL_MS`, 150);
  const deadline = Date.now() + timeoutMs(`UPNOTE_${phase}_TIMEOUT_MS`, PHASE_TIMEOUTS[phase]);
  for (;;) {
    if (check()) return true;
    if (Date.now() >= deadline) return false;
    await sleep(poll);
  }
}

function requireRunning(): void {
  if (!isUpNoteRunning()) throw new Error('UpNote is not running, so nothing was changed. Open UpNote and try again.');
}

function requireEditable(noteId: string, expectedRevision?: number): Note {
  const note = getNote(noteId);
  if (!note) throw new Error(`Note not found: ${noteId}`);
  if (note.trashed) throw new Error(`Note "${note.title}" is in the Trash. Restore it in UpNote before changing it.`);
  if (note.shared) {
    throw new Error(`Note "${note.title}" has a share link, which this change could break. Edit it in UpNote instead.`);
  }
  if (expectedRevision !== undefined && note.revision !== expectedRevision) {
    throw new Error(
      `Note "${note.title}" changed since you read it (revision ${note.revision}, expected ${expectedRevision}). ` +
      'Nothing was changed. Read it again and redo the edit.'
    );
  }
  return note;
}

function describeSideEffects(before: Note, notebooksBefore: string[], after: Note): string[] {
  const lost = notebooksBefore.filter((id) => !notebookIdsOf(after.id).includes(id));
  return [
    ...(lost.length > 0 ? [`The note is no longer in notebook(s) ${lost.join(', ')}.`] : []),
    ...(before.pinned && !after.pinned ? ['The note is no longer pinned.'] : []),
    ...(before.bookmarked && !after.bookmarked ? ['The note is no longer bookmarked.'] : []),
  ];
}

/** Undo our write. False if the note was trashed or changed meanwhile, so there was nothing safe to undo. */
function putBack(original: Note, written: NoteContent): boolean {
  const content = { ...original, hasTodo: original.hasTodo ?? 0 };
  return writeNoteContent(original.id, content, { html: written.html, revision: original.revision }, original.synced);
}

async function sendToTrash(noteId: string): Promise<string | null> {
  try {
    moveToTrash(noteId);
  } catch (err) {
    return (err as Error).message;
  }
  return (await waitUntil('TRASH', () => getNote(noteId)?.trashed === 1)) ? null : 'UpNote did not respond to the link';
}

async function bringBack(noteId: string): Promise<boolean> {
  for (let attempt = 0; attempt < RESTORE_ATTEMPTS; attempt++) {
    try {
      restoreNote(noteId);
    } catch {
      continue; // The caller reports the failure once every attempt is used up.
    }
    if (await waitUntil('RESTORE', () => getNote(noteId)?.trashed === 0)) return true;
  }
  return false;
}

/**
 * Change a note's content so that it lasts. UpNote does not notice direct
 * database writes: it neither uploads them nor raises the revision, and drops
 * them at its next restart. It does re-save a note from the database when the
 * note is trashed or restored, so that round trip follows every write.
 * Callers must hold the edit lock.
 */
async function applyHtml(note: Note, html: string): Promise<SaveResult> {
  const content = describeNote(html);
  const notebooks = notebookIdsOf(note.id);
  const backupPath = backupNote(note);
  const backupHint = `The original is saved at ${backupPath}.`;

  if (!writeNoteContent(note.id, content, { html: note.html, revision: note.revision })) {
    throw new Error(`Note "${note.title}" changed while it was being edited. Nothing was changed; read it again and retry.`);
  }

  const failure = await sendToTrash(note.id);
  if (failure && putBack(note, content)) {
    throw new Error(`Edit not applied: ${failure}. The original content was put back. ${LINK_HINT} ${backupHint}`);
  }
  if (!(await bringBack(note.id))) {
    throw new Error(
      `Note "${note.title}" has the new content but is stuck in UpNote's Trash. Restore it there by hand. ${LINK_HINT} ${backupHint}`
    );
  }

  const synced = await waitUntil('SYNC', () => getNote(note.id)?.synced === 1);
  const saved = getNote(note.id);
  if (!saved || (saved.html !== html && describeNote(saved.html).text !== content.text)) {
    throw new Error(`UpNote saved different content than the edit to "${note.title}". Check the note in UpNote. ${backupHint}`);
  }
  return {
    noteId: note.id,
    title: saved.title,
    status: synced ? 'synced' : 'saved-locally',
    revision: saved.revision,
    warnings: describeSideEffects(note, notebooks, saved),
    backupPath,
  };
}

/** Replace a note's whole body with Markdown, keeping its title. */
export async function editNote(noteId: string, markdown: string, opts: EditOptions = {}): Promise<SaveResult> {
  return withEditLock(async () => {
    requireRunning();
    const note = requireEditable(noteId, opts.expectedRevision);
    const loss = findContentLoss(note.html);
    if (loss.length > 0 && !opts.allowLoss) {
      throw new Error(
        `Rewriting "${note.title}" would delete ${loss.join(', ')}, which Markdown cannot carry. Nothing was changed. ` +
        'Append to the note or replace text in it instead, or pass allowLoss=true to delete them.'
      );
    }
    const body = await markdownToHtml(stripLeadingTitle(markdown, note.title));
    const result = await applyHtml(note, buildNoteHtml(note.title, body));
    const colors = hasTextColors(note.html) ? ['Text colors or highlights in the old version were not carried over.'] : [];
    return { ...result, warnings: [...result.warnings, ...colors] };
  });
}

/** Add Markdown to the end of a note without touching what is there. */
export async function appendToNote(
  noteId: string, markdown: string, opts: Pick<EditOptions, 'expectedRevision'> = {}
): Promise<SaveResult> {
  return withEditLock(async () => {
    requireRunning();
    const note = requireEditable(noteId, opts.expectedRevision);
    return applyHtml(note, `${note.html}\n${await markdownToHtml(markdown)}`);
  });
}

/** Swap exact visible text for other text, keeping all formatting around it. */
export async function replaceInNote(
  noteId: string, find: string, replacement: string,
  opts: Pick<EditOptions, 'expectedRevision'> & { replaceAll?: boolean } = {}
): Promise<SaveResult & { replaced: number }> {
  if (!find) throw new Error('The text to find is empty.');
  if (/[\r\n]/.test(find + replacement)) {
    throw new Error('Find and replacement text cannot contain line breaks. Work on one line at a time, or edit the whole note.');
  }
  return withEditLock(async () => {
    requireRunning();
    const note = requireEditable(noteId, opts.expectedRevision);
    const { html, count } = replaceTextInHtml(note.html, find, replacement, opts.replaceAll ?? false);
    if (count === 0) {
      throw new Error(`No match for "${find}" in "${note.title}". Use the note's visible text, without Markdown symbols.`);
    }
    if (count > 1 && !opts.replaceAll) {
      throw new Error(`Found ${count} matches for "${find}" in "${note.title}". Give longer text that matches once, or set replaceAll=true.`);
    }
    return { ...(await applyHtml(note, html)), replaced: count };
  });
}

/** Move a note to the Trash and confirm it arrived. */
export async function trashNote(noteId: string): Promise<void> {
  await withEditLock(async () => {
    const note = getNote(noteId);
    if (!note) throw new Error(`Note not found: ${noteId}`);
    if (note.trashed) return;
    requireRunning();
    const failure = await sendToTrash(noteId);
    if (failure) throw new Error(`Could not confirm that "${note.title}" reached the Trash: ${failure}. ${LINK_HINT}`);
  });
}

/** UpNote's link picks a notebook by name, so the name must point at exactly one. */
function notebookTitleFor(notebookId: string): string {
  const notebooks = listNotebooks();
  const target = notebooks.find((n) => n.id === notebookId);
  if (!target) throw new Error(`Notebook not found: ${notebookId}. Nothing was changed.`);
  if (notebooks.filter((n) => n.title === target.title).length > 1) {
    throw new Error(
      `More than one notebook is named "${target.title}", and UpNote can only pick one by name. Nothing was changed; rename one first.`
    );
  }
  return target.title;
}

export interface CreateOptions {
  title: string;
  markdown?: string;
  notebookId?: string;
  newWindow?: boolean;
}

async function createAndConfirm(opts: CreateOptions): Promise<SaveResult> {
  requireRunning();
  const title = opts.title.replace(/\s+/g, ' ').trim();
  if (!title) throw new Error('The note title is empty.');
  const notebookTitle = opts.notebookId ? notebookTitleFor(opts.notebookId) : undefined;
  const text = stripLeadingTitle(opts.markdown ?? '', title) || undefined;
  const fitsInLink = encodeURIComponent(`${text ?? ''}${title}${notebookTitle ?? ''}`).length <= MAX_LINK_TEXT;

  const since = Date.now() - 1000;
  createNote({ title, text: fitsInLink ? text : undefined, notebookTitle, newWindow: opts.newWindow });
  let noteId: string | null = null;
  if (!(await waitUntil('APPEAR', () => (noteId = findRecentNoteByTitle(title, since)) !== null)) || !noteId) {
    throw new Error(
      `Could not confirm that note "${title}" was created: it did not appear in UpNote's database in time. ` +
      `Check UpNote before retrying, so a late note is not duplicated. ${LINK_HINT}`
    );
  }
  const id: string = noteId;
  const inNotebook = !opts.notebookId || (await waitUntil('APPEAR', () => notebookIdsOf(id).includes(opts.notebookId!)));
  let synced = await waitUntil('SYNC', () => getNote(id)?.synced === 1);

  if (text && !fitsInLink) {
    const filled = await applyHtml(requireEditable(id), buildNoteHtml(title, await markdownToHtml(text)));
    synced = filled.status === 'synced';
  }
  const saved = getNote(id);
  const hasBody = !text || (saved?.text ?? '').trim().length > title.length;
  return {
    noteId: id,
    title,
    status: synced ? 'synced' : 'saved-locally',
    revision: saved?.revision ?? null,
    warnings: [
      ...(inNotebook ? [] : [`The note was not seen in notebook ${opts.notebookId}.`]),
      ...(hasBody ? [] : ['The note content was not seen in UpNote; read the note back to check it.']),
    ],
  };
}

/** Create a note and confirm that UpNote has it, with its content and notebook. */
export async function createNoteVerified(opts: CreateOptions): Promise<SaveResult> {
  return withEditLock(() => createAndConfirm(opts));
}

/** Create a notebook and return its ID once UpNote has saved it. */
export async function createNotebookVerified(title: string): Promise<string> {
  return withEditLock(async () => {
    requireRunning();
    const existing = findNotebookIdByTitle(title);
    if (existing) throw new Error(`A notebook named "${title}" already exists: ${existing}. Nothing was changed.`);
    createNotebook(title);
    let notebookId: string | null = null;
    if (!(await waitUntil('APPEAR', () => (notebookId = findNotebookIdByTitle(title)) !== null)) || !notebookId) {
      throw new Error(`Could not confirm that notebook "${title}" was created. Check UpNote before retrying. ${LINK_HINT}`);
    }
    return notebookId;
  });
}

function requireCopyable(note: Note): void {
  const loss = findContentLoss(note.html).filter((l) => !l.includes('merged'));
  if (loss.length > 0) {
    throw new Error(`"${note.title}" holds ${loss.join(', ')}, which a copy could lose. Move it in UpNote instead.`);
  }
  if (note.isTemplate) throw new Error(`"${note.title}" is a template. Move it in UpNote instead.`);
  const linking = findNotesLinkingTo(note.id);
  if (linking.length > 0) {
    throw new Error(`${linking.length} other note(s) contain links to "${note.title}", which moving it would break. Move it in UpNote instead.`);
  }
}

async function fillCopy(copyId: string, original: Note): Promise<SaveResult> {
  try {
    return await applyHtml(requireEditable(copyId), original.html);
  } catch (err) {
    throw new Error(`Move not finished; the original note is unchanged. The incomplete copy is note ${copyId}. ${(err as Error).message}`);
  }
}

/**
 * Move a note to another notebook. UpNote has no link for this, so the note is
 * copied there, the copy is checked, and only then is the original trashed.
 */
export async function moveNote(noteId: string, notebookId: string): Promise<SaveResult> {
  return withEditLock(async () => {
    requireRunning();
    const note = requireEditable(noteId);
    if (notebookIdsOf(noteId).join() === notebookId) throw new Error(`"${note.title}" is already in that notebook.`);
    requireCopyable(note);

    const copy = await createAndConfirm({ title: note.title || 'Untitled', notebookId });
    if (copy.warnings.length > 0) {
      throw new Error(`${copy.warnings.join(' ')} The original is unchanged; the incomplete copy is note ${copy.noteId}.`);
    }
    const filled = await fillCopy(copy.noteId, note);
    const backupPath = backupNote(note);
    const failure = await sendToTrash(noteId);
    return {
      ...filled,
      backupPath,
      warnings: [
        ...filled.warnings,
        ...(failure ? [`The original (${noteId}) could not be moved to the Trash, so there are now two copies.`] : []),
        ...(note.pinned ? ['The original was pinned; the copy is not.'] : []),
        ...(note.bookmarked ? ['The original was bookmarked; the copy is not.'] : []),
      ],
    };
  });
}
