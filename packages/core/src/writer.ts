import { execFileSync, spawnSync } from 'child_process';
import { existsSync } from 'fs';
import { join } from 'path';
import { isUpNoteRunning, powershellPath } from './app.js';

const SEND_TIMEOUT_MS = 15_000;

export interface CreateNoteOptions {
  title: string;
  /** Body in Markdown, rendered by UpNote itself. */
  text?: string;
  /** Notebook NAME. UpNote creates a new notebook if none has this name. */
  notebookTitle?: string;
  newWindow?: boolean;
}

export interface OpenNoteOptions {
  noteId: string;
  newWindow?: boolean;
}

function buildUrl(endpoint: string, params: Record<string, string | undefined>): string {
  const base = `upnote://x-callback-url/${endpoint}`;
  const filtered = Object.entries(params).filter(([, v]) => v !== undefined && v !== '');
  if (filtered.length === 0) return base;
  const qs = filtered.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v!)}`).join('&');
  return `${base}?${qs}`;
}

function findUpNoteExe(): string | null {
  const exe = process.env['UPNOTE_EXE'] ?? join(process.env['LOCALAPPDATA'] ?? '', 'Programs', 'UpNote', 'UpNote.exe');
  return existsSync(exe) ? exe : null;
}

/**
 * Hand a link to UpNote. A clean return does NOT prove UpNote acted on it, so
 * callers that need certainty must check the database.
 */
function openUrl(url: string): void {
  const exe = findUpNoteExe();
  if (exe && isUpNoteRunning()) {
    // The running app takes the link and this second copy exits. Going direct
    // avoids the shell, whose length limit would cut long notes short.
    const result = spawnSync(exe, [url], { stdio: 'ignore', timeout: SEND_TIMEOUT_MS });
    if (result.error) throw new Error(`Failed to send a link to UpNote: ${result.error.message}`);
    return;
  }
  try {
    // The link travels in the environment, so nothing in it is parsed as code.
    execFileSync(powershellPath(), ['-NoProfile', '-Command', 'Start-Process -FilePath $env:UPNOTE_LINK'], {
      stdio: 'ignore', windowsHide: true, env: { ...process.env, UPNOTE_LINK: url },
    });
  } catch (err) {
    throw new Error(
      `Failed to send a link to UpNote: ${(err as Error).message}. ` +
      `Check that UpNote is installed and the upnote:// protocol handler is registered.`
    );
  }
}

const flag = (value: boolean | undefined): string | undefined => (value ? 'true' : undefined);

export function createNote(opts: CreateNoteOptions): void {
  openUrl(buildUrl('note/new', {
    title: opts.title,
    text: opts.text,
    markdown: flag(Boolean(opts.text)),
    notebook: opts.notebookTitle,
    new_window: flag(opts.newWindow),
  }));
}

export function openNote(opts: OpenNoteOptions): void {
  openUrl(buildUrl('openNote', { noteId: opts.noteId, new_window: flag(opts.newWindow) }));
}

export function moveToTrash(noteId: string): void {
  openUrl(buildUrl('note/moveToTrash', { noteId }));
}

export function restoreNote(noteId: string): void {
  openUrl(buildUrl('note/restore', { noteId }));
}

export function createNotebook(title: string): void {
  openUrl(buildUrl('notebook/new', { title }));
}

export function openNotebook(notebookId: string): void {
  openUrl(buildUrl('openNotebook', { notebookId }));
}

export function searchUi(query: string): void {
  openUrl(buildUrl('view', { action: 'search', query }));
}

export function viewTag(tagName: string): void {
  openUrl(buildUrl('tag/view', { tag: tagName }));
}

export function viewFilter(filterId: string): void {
  openUrl(buildUrl('openFilter', { filterId }));
}
