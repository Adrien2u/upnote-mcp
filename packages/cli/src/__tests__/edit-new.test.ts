import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';

const core = vi.hoisted(() => ({ createNoteVerified: vi.fn(), editNote: vi.fn(), getNote: vi.fn() }));
vi.mock('@upnote/core', () => core);

import { registerEditCommand } from '../commands/edit.js';
import { registerNewCommand } from '../commands/new.js';

const saved = { noteId: 'n1', title: 'T', status: 'synced', revision: 2, warnings: ['careful'], backupPath: 'b.json' };
let out: string[];

async function run(...args: string[]): Promise<string> {
  const program = new Command();
  registerEditCommand(program);
  registerNewCommand(program);
  await program.parseAsync(['node', 'upnote', ...args]);
  return out.join('\n');
}

beforeEach(() => {
  out = [];
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation((s: string) => void out.push(s));
  core.getNote.mockReturnValue({ title: 'T' });
  core.editNote.mockResolvedValue(saved);
  core.createNoteVerified.mockResolvedValue(saved);
});
afterEach(() => {
  process.exitCode = undefined;
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('edit', () => {
  it('edits in place and reports the outcome, warnings and backup', async () => {
    const text = await run('edit', 'n1', '--content', 'x', '--allow-loss');
    expect(core.editNote).toHaveBeenCalledWith('n1', 'x', { allowLoss: true });
    expect(text).toMatch(/Updated note "T".*uploaded.*careful.*b\.json/s);
  });
  it('says when the upload was not confirmed', async () => {
    core.editNote.mockResolvedValue({ ...saved, status: 'saved-locally' });
    expect(await run('edit', 'n1', '--content', 'x')).toMatch(/not confirmed/);
  });
  it('leaves the original alone in safe mode', async () => {
    expect(await run('edit', 'n1', '--content', 'x', '--safe')).toMatch(/Created separate note/);
    expect(core.editNote).not.toHaveBeenCalled();
  });
  it('fails for a missing note', async () => {
    core.getNote.mockReturnValue(null);
    expect(await run('edit', 'zz', '--content', 'x')).toMatch(/not found/);
    expect(process.exitCode).toBe(1);
  });
});

describe('new', () => {
  it('says whether the upload was confirmed', async () => {
    expect(await run('new', '--title', 'T')).toMatch(/uploaded/);
    core.createNoteVerified.mockResolvedValue({ ...saved, status: 'saved-locally' });
    expect(await run('new', '--title', 'T')).toMatch(/not confirmed/);
  });
  it('passes the notebook and content on', async () => {
    expect(await run('new', '--title', 'T', '--notebook', 'nb', '--content', 'x')).toMatch(/id: n1/);
    expect(core.createNoteVerified).toHaveBeenCalledWith({ title: 'T', markdown: 'x', notebookId: 'nb', newWindow: undefined });
  });
  it('fails visibly', async () => {
    core.createNoteVerified.mockRejectedValue(new Error('UpNote is not running'));
    expect(await run('new', '--title', 'T')).toContain('not running');
    expect(process.exitCode).toBe(1);
  });
});
