import { describe, it, expect, vi, beforeEach } from 'vitest';

// The MCP layer is pure orchestration over @upnote/core, so core is faked here.
// That keeps these tests about the thing that actually broke in production:
// what the tool *tells the caller* when a phase times out.
const core = vi.hoisted(() => ({
  createNote: vi.fn(),
  openNote: vi.fn(),
  openNotebook: vi.fn(),
  writeNote: vi.fn(),
  findRecentNoteByTitle: vi.fn(),
  getNote: vi.fn(),
  assignNoteToNotebook: vi.fn(),
  moveToTrash: vi.fn(),
  markdownToHtml: vi.fn(async (md: string) => `<p>${md}</p>`),
  htmlToMarkdown: vi.fn((h: string) => h),
  listNotebooks: vi.fn(() => []),
  listNotes: vi.fn(() => []),
  searchNotes: vi.fn(() => []),
  listTags: vi.fn(() => []),
  getBookmarked: vi.fn(() => []),
  listTemplates: vi.fn(() => []),
  createNotebook: vi.fn(),
  searchUi: vi.fn(),
  viewTag: vi.fn(),
  viewFilter: vi.fn(),
  moveNoteToNotebook: vi.fn(),
  permanentlyDeleteNote: vi.fn(),
  getFilters: vi.fn(() => []),
  getDbPath: vi.fn(() => 'C:/Fake/UpNote/upnote.sqlite3'),
  getDataVersion: vi.fn(() => 17),
  KNOWN_DATA_VERSIONS: [16, 17],
}));

vi.mock('@upnote/core', () => core);

// upnote_move_to_trash shells out to PowerShell directly; never launch UpNote in tests.
vi.mock('child_process', () => ({ execSync: vi.fn() }));

import { execSync } from 'child_process';
import { registerTools } from '../tools.js';

type Handler = (params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;

/** Minimal stand-in for McpServer that just captures registered handlers. */
function collectTools(): Map<string, Handler> {
  const tools = new Map<string, Handler>();
  const server = {
    tool: (name: string, _desc: string, _schema: unknown, handler: Handler) => {
      tools.set(name, handler);
    },
  };
  registerTools(server as never);
  return tools;
}

async function callToolResult(
  name: string,
  params: Record<string, unknown> = {}
): Promise<{ text: string; isError: boolean }> {
  const handler = collectTools().get(name);
  if (!handler) throw new Error(`tool not registered: ${name}`);
  const result = await handler(params);
  return { text: result.content.map((c) => c.text).join('\n'), isError: result.isError ?? false };
}

async function callTool(name: string, params: Record<string, unknown> = {}): Promise<string> {
  return (await callToolResult(name, params)).text;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  // Keep the polling loops fast in tests.
  vi.stubEnv('UPNOTE_APPEAR_TIMEOUT_MS', '300');
  vi.stubEnv('UPNOTE_APPEAR_POLL_MS', '10');
  vi.stubEnv('UPNOTE_SYNC_TIMEOUT_MS', '300');
  vi.stubEnv('UPNOTE_SYNC_POLL_MS', '10');
  vi.stubEnv('UPNOTE_TRASH_TIMEOUT_MS', '300');
  vi.stubEnv('UPNOTE_TRASH_POLL_MS', '10');
});

describe('tool registration', () => {
  it('registers every tool exactly once', () => {
    const tools = collectTools();
    expect(tools.size).toBe(19);
    expect([...tools.keys()]).toContain('upnote_create_note');
  });

  it('registers the diagnostics tool', () => {
    expect(collectTools().has('upnote_diagnose')).toBe(true);
  });
});

describe('upnote_create_note — timeout honesty', () => {
  it('reports full success when the note appears and sync confirms', async () => {
    core.findRecentNoteByTitle.mockReturnValue('note-1');
    core.getNote.mockReturnValue({ id: 'note-1', synced: 1 });

    const text = await callTool('upnote_create_note', { title: 'T', markdownContent: '# hi' });

    expect(text).toContain('note-1');
    expect(text).not.toMatch(/could not be confirmed/i);
  });

  it('warns when the note never syncs, instead of reporting plain success', async () => {
    core.findRecentNoteByTitle.mockReturnValue('note-1');
    core.getNote.mockReturnValue({ id: 'note-1', synced: 0 }); // never reaches 1

    const text = await callTool('upnote_create_note', { title: 'T', markdownContent: '# hi' });

    expect(text).toMatch(/sync could not be confirmed/i);
    expect(text).toContain('note-1');
  });

  it.each([
    ['with Markdown', 'upnote_create_note', { title: 'T', markdownContent: '# hi' }],
    ['without Markdown', 'upnote_create_note', { title: 'T' }],
    ['without Markdown, with a notebook', 'upnote_create_note', { title: 'T', notebookId: 'nb-1' }],
    ['as a safe edit', 'upnote_edit_note', { noteId: 'old-1', markdownContent: '# hi', safe: true }],
  ])('returns an error when a note created %s never appears', async (_case, tool, params) => {
    core.findRecentNoteByTitle.mockReturnValue(null);
    core.getNote.mockReturnValue({ id: 'old-1', title: 'T', synced: 1 });

    const { text, isError } = await callToolResult(tool, params);

    expect(isError).toBe(true);
    expect(text).not.toMatch(/^Created/);
    expect(text).toMatch(/before retrying/i);
    expect(text).toMatch(/administrator/i);
    expect(core.writeNote).not.toHaveBeenCalled();
    expect(core.assignNoteToNotebook).not.toHaveBeenCalled();
  });

  it('does not count time spent sending the link against the appear timeout', async () => {
    core.createNote.mockImplementationOnce(() => {
      const end = Date.now() + 400; // longer than UPNOTE_APPEAR_TIMEOUT_MS
      while (Date.now() < end) { /* block, as execSync does */ }
    });
    core.findRecentNoteByTitle.mockReturnValue('note-1');

    const { text, isError } = await callToolResult('upnote_create_note', { title: 'T' });

    expect(isError).toBe(false);
    expect(text).toContain('note-1');
  });

  it('returns the note ID for a title-only note that appears late', async () => {
    core.findRecentNoteByTitle.mockReturnValueOnce(null).mockReturnValue('note-1');

    const { text, isError } = await callToolResult('upnote_create_note', { title: 'T' });

    expect(isError).toBe(false);
    expect(text).toContain('note-1');
  });

  it('assigns a title-only note to its notebook once it appears', async () => {
    core.findRecentNoteByTitle.mockReturnValue('note-1');

    const text = await callTool('upnote_create_note', { title: 'T', notebookId: 'nb-1' });

    expect(core.assignNoteToNotebook).toHaveBeenCalledWith('note-1', 'nb-1');
    expect(text).toContain('note-1');
  });

  it('mentions the upnote:// protocol handler when the note never appears', async () => {
    core.findRecentNoteByTitle.mockReturnValue(null);

    const text = await callTool('upnote_create_note', { title: 'T', markdownContent: '# hi' });

    expect(text).toMatch(/upnote:\/\//);
  });

  it('surfaces a failed notebook assignment on the title-only path', async () => {
    core.findRecentNoteByTitle.mockReturnValue('note-1');
    core.assignNoteToNotebook.mockImplementation(() => { throw new Error('no such notebook'); });

    const text = await callTool('upnote_create_note', { title: 'T', notebookId: 'nb-1' });

    expect(text).toMatch(/no such notebook/);
  });
});

describe('note text — title line', () => {
  // UpNote re-derives a note's title from the first line of its text on re-save.
  it.each([
    ['upnote_create_note', { title: 'My title', markdownContent: '**hi** there' }],
    ['upnote_edit_note', { noteId: 'note-1', markdownContent: '**hi** there' }],
    ['upnote_edit_note', { noteId: 'note-1', markdownContent: '**hi** there', safe: true }],
  ])('%s stores the title as the first line of the text (%o)', async (tool, params) => {
    core.findRecentNoteByTitle.mockReturnValue('note-1');
    core.getNote.mockReturnValue({ id: 'note-1', title: 'My title', synced: 1 });

    await callTool(tool, params);

    expect(core.writeNote).toHaveBeenCalledWith('note-1', expect.objectContaining({
      title: 'My title',
      text: 'My title\nhi there',
      summary: 'hi there',
    }));
  });
});

describe('upnote_move_to_trash — verification', () => {
  it('warns when the note is still not trashed afterwards', async () => {
    core.getNote.mockReturnValue({ id: 'note-1', trashed: 0 });

    const text = await callTool('upnote_move_to_trash', { noteId: 'note-1' });

    expect(text).toMatch(/could not confirm/i);
  });

  it('skips the PowerShell profile when sending the link', async () => {
    core.getNote.mockReturnValue({ id: 'note-1', trashed: 1 });

    await callTool('upnote_move_to_trash', { noteId: 'note-1' });

    expect(vi.mocked(execSync).mock.calls[0][0]).toMatch(/^powershell -NoProfile /);
  });

  it('confirms plainly when the note did move to trash', async () => {
    core.getNote.mockReturnValue({ id: 'note-1', trashed: 1 });

    const text = await callTool('upnote_move_to_trash', { noteId: 'note-1' });

    expect(text).toMatch(/trash/i);
    expect(text).not.toMatch(/could not confirm/i);
  });
});

describe('upnote_diagnose', () => {
  it('reports the UpNote dataVersion', async () => {
    const text = await callTool('upnote_diagnose');
    expect(text).toMatch(/dataVersion/i);
  });
});
