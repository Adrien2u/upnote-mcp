import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Never open a real link in tests.
const cp = vi.hoisted(() => ({ spawnSync: vi.fn(), execFileSync: vi.fn() }));
const app = vi.hoisted(() => ({ isUpNoteRunning: vi.fn() }));
vi.mock('child_process', () => cp);
vi.mock('../app.js', async (orig) => ({ ...(await orig<typeof import('../app.js')>()), ...app }));

import {
  createNote, openNote, createNotebook, openNotebook, searchUi, viewTag, viewFilter, moveToTrash, restoreNote,
} from '../writer.js';

beforeEach(() => {
  cp.spawnSync.mockReset().mockReturnValue({ status: 0 });
  cp.execFileSync.mockReset();
  app.isUpNoteRunning.mockReturnValue(true);
  vi.stubEnv('UPNOTE_EXE', process.execPath); // any file that exists
});

afterEach(() => vi.unstubAllEnvs());

const getCapturedUrl = (): string => (cp.spawnSync.mock.calls[0][1] as string[])[0];

describe('sending links', () => {
  it('hands the link straight to the running app, with no shell to cut it short', () => {
    createNote({ title: 'T', text: 'x'.repeat(20000) });
    expect(cp.spawnSync).toHaveBeenCalledTimes(1);
    expect(cp.spawnSync.mock.calls[0][0]).toBe(process.execPath);
    expect(cp.spawnSync.mock.calls[0][2]).not.toHaveProperty('shell');
    expect(getCapturedUrl()).toContain('x'.repeat(20000));
  });

  it('reports a failed send', () => {
    cp.spawnSync.mockReturnValue({ error: new Error('ETIMEDOUT') });
    expect(() => openNote({ noteId: 'n' })).toThrow(/ETIMEDOUT/);
  });

  it.each([
    ['UpNote is closed', () => app.isUpNoteRunning.mockReturnValue(false)],
    ['UpNote is installed elsewhere', () => vi.stubEnv('UPNOTE_EXE', 'C:/nope/UpNote.exe')],
  ])('uses the protocol handler when %s, keeping the link out of the command', (_name, arrange) => {
    arrange();
    openNote({ noteId: "a';calc;'" });
    const [exe, args, opts] = cp.execFileSync.mock.calls[0] as [string, string[], { env: Record<string, string> }];
    expect(exe).toMatch(/^[A-Z]:\\.*\\powershell\.exe$/i);
    expect(args).toContain('-NoProfile');
    expect(args.join(' ')).not.toContain('calc');
    expect(opts.env.UPNOTE_LINK).toContain('openNote?noteId=');
  });

  it('explains a missing protocol handler', () => {
    app.isUpNoteRunning.mockReturnValue(false);
    cp.execFileSync.mockImplementation(() => { throw new Error('x'); });
    expect(() => openNote({ noteId: 'n' })).toThrow(/protocol handler/);
  });
});

describe('createNote', () => {
  it('sends a bare title', () => {
    createNote({ title: 'Q&A / Notes', newWindow: false });
    expect(getCapturedUrl()).toBe('upnote://x-callback-url/note/new?title=Q%26A%20%2F%20Notes');
  });

  it('uses the documented markdown, notebook and new_window parameters', () => {
    createNote({ title: 'T', text: '**b**', notebookTitle: 'My Life', newWindow: true });
    expect(getCapturedUrl()).toBe(
      'upnote://x-callback-url/note/new?title=T&text=**b**&markdown=true&notebook=My%20Life&new_window=true'
    );
  });
});

describe('other links', () => {
  it.each([
    ['openNote?noteId=n1', () => openNote({ noteId: 'n1' })],
    ['openNote?noteId=n1&new_window=true', () => openNote({ noteId: 'n1', newWindow: true })],
    ['note/moveToTrash?noteId=n1', () => moveToTrash('n1')],
    ['note/restore?noteId=n1', () => restoreNote('n1')],
    ['notebook/new?title=My%20Notebook', () => createNotebook('My Notebook')],
    ['view?action=search&query=hello%20world', () => searchUi('hello world')],
  ])('builds %s', (expected, send) => {
    send();
    expect(getCapturedUrl()).toBe(`upnote://x-callback-url/${expected}`);
  });
});

describe('openNotebook', () => {
  it('builds upnote://x-callback-url/openNotebook URL', () => {
    openNotebook('nb-abc');
    expect(getCapturedUrl()).toContain('upnote://x-callback-url/openNotebook');
  });

  it('includes notebookId', () => {
    openNotebook('nb-xyz');
    expect(getCapturedUrl()).toContain('notebookId=nb-xyz');
  });
});

describe('viewTag', () => {
  it('builds upnote://x-callback-url/tag/view URL', () => {
    viewTag('work');
    expect(getCapturedUrl()).toContain('upnote://x-callback-url/tag/view');
  });

  it('includes tag parameter', () => {
    viewTag('project-alpha');
    expect(getCapturedUrl()).toContain('tag=project-alpha');
  });
});

describe('viewFilter', () => {
  it('builds upnote://x-callback-url/openFilter URL', () => {
    viewFilter('today');
    expect(getCapturedUrl()).toContain('upnote://x-callback-url/openFilter');
  });

  it('includes filterId', () => {
    viewFilter('week');
    expect(getCapturedUrl()).toContain('filterId=week');
  });
});
