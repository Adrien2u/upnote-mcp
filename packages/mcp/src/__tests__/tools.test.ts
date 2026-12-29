import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

// The MCP layer only passes calls to @upnote/core and words the outcome, so
// core is faked: these tests are about what the caller is told.
const saved = { noteId: 'note-1', title: 'T', status: 'synced', revision: 5, warnings: [] as string[], backupPath: 'C:/b.json' };
const core = vi.hoisted(() => ({
  listNotebooks: vi.fn(() => [{ id: 'nb' }]), listNotes: vi.fn(() => []), searchNotes: vi.fn(() => []), listTags: vi.fn(() => []),
  getBookmarked: vi.fn(() => []), listTemplates: vi.fn(() => []), getNote: vi.fn(),
  noteToMarkdown: vi.fn(() => '# T\n\nbody'),
  openNote: vi.fn(), openNotebook: vi.fn(), searchUi: vi.fn(), viewTag: vi.fn(), viewFilter: vi.fn(),
  getDbPath: vi.fn(() => 'C:/Fake/UpNote/upnote.sqlite3'), getDataVersion: vi.fn(() => 17), KNOWN_DATA_VERSIONS: [16, 17],
  isUpNoteRunning: vi.fn(() => true), isUpNoteElevated: vi.fn(() => false), countUnsyncedNotes: vi.fn(() => 0),
  readSyncRejections: vi.fn((): unknown => ({ count: 0, latest: null })),
  createNoteVerified: vi.fn(), editNote: vi.fn(), appendToNote: vi.fn(), replaceInNote: vi.fn(), trashNote: vi.fn(),
  moveNote: vi.fn(), permanentlyDeleteNote: vi.fn(), createNotebookVerified: vi.fn(),
}));
vi.mock('@upnote/core', () => core);

import { registerTools } from '../tools.js';

type Result = { content: Array<{ text: string }>; isError?: boolean };
interface Tool { description: string; schema: z.ZodRawShape; handler: (p: Record<string, unknown>) => Promise<Result> }

function collectTools(): Map<string, Tool> {
  const tools = new Map<string, Tool>();
  registerTools({
    tool: (name: string, description: string, schema: z.ZodRawShape, handler: Tool['handler']) => {
      if (tools.has(name)) throw new Error(`registered twice: ${name}`);
      tools.set(name, { description, schema, handler });
    },
  } as never);
  return tools;
}

async function call(name: string, params: Record<string, unknown> = {}): Promise<{ text: string; isError: boolean }> {
  const tool = collectTools().get(name)!;
  const result = await tool.handler(z.object(tool.schema).parse(params));
  return { text: result.content.map((c) => c.text).join('\n'), isError: result.isError ?? false };
}

beforeEach(() => {
  vi.clearAllMocks();
  for (const f of [core.createNoteVerified, core.editNote, core.appendToNote, core.moveNote]) f.mockResolvedValue(saved);
  core.replaceInNote.mockResolvedValue({ ...saved, replaced: 2 });
  core.createNotebookVerified.mockResolvedValue('nb-9');
  core.trashNote.mockResolvedValue(undefined);
  core.permanentlyDeleteNote.mockReturnValue(undefined);
  core.isUpNoteRunning.mockReturnValue(true);
  core.isUpNoteElevated.mockReturnValue(false);
  core.getNote.mockReturnValue({ id: 'note-1', title: 'T', html: '<h2>T</h2>', revision: 7, trashed: 0 });
});

describe('registration', () => {
  it('registers 21 tools, including the two partial-edit ones', () => {
    const names = [...collectTools().keys()];
    expect(names).toHaveLength(21);
    expect(names).toEqual(expect.arrayContaining(['upnote_append_to_note', 'upnote_replace_in_note', 'upnote_diagnose']));
  });

  it('no longer claims that edits sync on focus', () => {
    for (const { description } of collectTools().values()) expect(description).not.toMatch(/on focus|experimental/i);
  });
});

const EDITS = [
  ['upnote_create_note', { title: 'T', markdownContent: 'x' }, 'createNoteVerified'],
  ['upnote_edit_note', { noteId: 'note-1', markdownContent: 'x' }, 'editNote'],
  ['upnote_edit_note', { noteId: 'note-1', markdownContent: 'x', safe: true }, 'createNoteVerified'],
  ['upnote_append_to_note', { noteId: 'note-1', markdownContent: 'x' }, 'appendToNote'],
  ['upnote_replace_in_note', { noteId: 'note-1', find: 'a', replace: '' }, 'replaceInNote'],
  ['upnote_move_note', { noteId: 'note-1', notebookId: 'nb-1' }, 'moveNote'],
] as const;

describe.each(EDITS)('%s %o', (tool, params, fn) => {
  it('gives the ID and revision when the change was uploaded', async () => {
    const { text, isError } = await call(tool, params);
    expect(isError).toBe(false);
    expect(text).toMatch(/note-1.*Revision: 5/);
    expect(text).toMatch(/uploaded it/);
  });

  it('says so when the upload was not confirmed, and passes on warnings', async () => {
    core[fn].mockResolvedValue({ ...saved, replaced: 1, status: 'saved-locally', warnings: ['No longer pinned.'] });
    const { text } = await call(tool, params);
    expect(text).toMatch(/not confirmed/);
    expect(text).toContain('Warning: No longer pinned.');
  });

  it('returns an error, not a success, when the change fails', async () => {
    core[fn].mockRejectedValue(new Error('UpNote is not running'));
    expect(await call(tool, params)).toEqual({ text: 'UpNote is not running', isError: true });
  });
});

describe('arguments', () => {
  it('passes the conflict and loss settings through', async () => {
    await call('upnote_edit_note', { noteId: 'n', markdownContent: 'x', expectedRevision: 7, allowLoss: true });
    expect(core.editNote).toHaveBeenCalledWith('n', 'x', { expectedRevision: 7, allowLoss: true });
    await call('upnote_replace_in_note', { noteId: 'n', find: 'a', replace: 'b', replaceAll: true });
    expect(core.replaceInNote).toHaveBeenCalledWith('n', 'a', 'b', { replaceAll: true, expectedRevision: undefined });
  });

  it('safe mode never edits the original, and fails for a missing one', async () => {
    await call('upnote_edit_note', { noteId: 'note-1', markdownContent: 'x', safe: true });
    expect(core.editNote).not.toHaveBeenCalled();
    core.getNote.mockReturnValue(null);
    expect((await call('upnote_edit_note', { noteId: 'z', markdownContent: 'x', safe: true })).isError).toBe(true);
  });
});

describe('trash, delete and notebooks', () => {
  it('confirms each, and reports failures as errors', async () => {
    expect((await call('upnote_move_to_trash', { noteId: 'n' })).text).toMatch(/Moved note n to the Trash/);
    expect((await call('upnote_create_notebook', { title: 'N' })).text).toContain('nb-9');
    core.trashNote.mockRejectedValue(new Error('Could not confirm'));
    expect((await call('upnote_move_to_trash', { noteId: 'n' })).isError).toBe(true);
    core.permanentlyDeleteNote.mockImplementation(() => { throw new Error('not in trash'); });
    expect((await call('upnote_delete_note', { noteId: 'n' })).isError).toBe(true);
  });

  it('does not claim a permanent delete has reached other devices', async () => {
    expect((await call('upnote_delete_note', { noteId: 'n' })).text).toMatch(/until UpNote is next restarted/);
  });
});

describe('reading', () => {
  it('returns the revision separately from the content', async () => {
    expect((await call('upnote_get_note', { noteId: 'note-1' })).text).toBe('# T\n\nbody\nRevision: 7');
    expect((await call('upnote_get_note', { noteId: 'note-1', format: 'html' })).text).toContain('<h2>T</h2>');
    expect((await call('upnote_get_note', { noteId: 'note-1', format: 'json' })).text).toContain('"revision": 7');
  });

  it('flags trashed notes and errors on missing ones', async () => {
    core.getNote.mockReturnValue({ id: 'n', title: 'T', html: '', revision: null, trashed: 1 });
    expect((await call('upnote_get_note', { noteId: 'n' })).text).toMatch(/none \(this note is in the Trash\)/);
    core.getNote.mockReturnValue(null);
    expect((await call('upnote_get_note', { noteId: 'n' })).isError).toBe(true);
  });

  it.each([
    ['upnote_list_notebooks', {}], ['upnote_list_notes', {}], ['upnote_search_notes', { query: 'q' }], ['upnote_list_tags', {}],
    ['upnote_get_bookmarked', {}], ['upnote_list_templates', {}],
  ])('%s returns JSON', async (tool, params) => {
    expect(Array.isArray(JSON.parse((await call(tool, params)).text))).toBe(true);
  });

  it.each([
    ['upnote_open_note', { noteId: 'n' }, 'openNote'], ['upnote_open_notebook', { notebookId: 'n' }, 'openNotebook'],
    ['upnote_search_ui', { query: 'q' }, 'searchUi'], ['upnote_view_tag', { tagName: 't' }, 'viewTag'],
    ['upnote_view_filter', { filterId: 'f' }, 'viewFilter'],
  ] as const)('%s opens UpNote', async (tool, params, fn) => {
    await call(tool, params);
    expect(core[fn]).toHaveBeenCalledTimes(1);
  });
});

describe('upnote_diagnose', () => {
  it('reports a healthy setup', async () => {
    const { text } = await call('upnote_diagnose');
    expect(text).toMatch(/dataVersion: 17/);
    expect(text).toMatch(/UpNote app: running$/m);
    expect(text).toMatch(/waiting to upload: 0/);
  });

  it('points out the problems that make edits fail', async () => {
    core.isUpNoteElevated.mockReturnValue(true);
    core.countUnsyncedNotes.mockReturnValue(2);
    core.readSyncRejections.mockReturnValue({ count: 20, latest: 'Dec 28' });
    const { text } = await call('upnote_diagnose');
    expect(text).toMatch(/as administrator/);
    expect(text).toMatch(/waiting to upload: 2/);
    expect(text).toMatch(/20, latest Dec 28/);
    core.isUpNoteRunning.mockReturnValue(false);
    expect((await call('upnote_diagnose')).text).toMatch(/NOT RUNNING/);
  });

  it('keeps reporting when one check fails', async () => {
    core.listNotebooks.mockImplementationOnce(() => { throw new Error('schema drift'); });
    core.readSyncRejections.mockImplementationOnce(() => { throw new Error('locked'); });
    core.getDbPath.mockImplementationOnce(() => { throw new Error('missing'); });
    core.getDataVersion.mockReturnValueOnce(99);
    const { text } = await call('upnote_diagnose');
    expect(text).toMatch(/schema drift/);
    expect(text).toMatch(/locked/);
    expect(text).toMatch(/NOT FOUND/);
    expect(text).toMatch(/has not been validated/);
  });
});
