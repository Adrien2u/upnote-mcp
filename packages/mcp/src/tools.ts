import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  listNotebooks,
  listNotes,
  searchNotes,
  getNote,
  listTags,
  getBookmarked,
  listTemplates,
  writeNote,
  findRecentNoteByTitle,
  assignNoteToNotebook,
  moveNoteToNotebook,
  permanentlyDeleteNote,
  createNote,
  openNote,
  createNotebook,
  openNotebook,
  searchUi,
  viewTag,
  viewFilter,
  htmlToMarkdown,
  markdownToHtml,
  getDbPath,
  getDataVersion,
  KNOWN_DATA_VERSIONS,
} from '@upnote/core';

/**
 * Polling budgets for the two-phase create. Defaults match the values these
 * loops shipped with; env overrides exist because a cold UpNote start or a slow
 * Firebase upload legitimately exceeds them, and a timeout here silently
 * degrades the result.
 */
function timeoutMs(name: string, fallback: number): number {
  const raw = process.env[name];
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

interface CreateResult {
  /** null when the note never appeared in SQLite (phase 1 timed out). */
  noteId: string | null;
  /** False when UpNote's initial upload was never observed (phase 2 timed out). */
  syncConfirmed: boolean;
}

const PROTOCOL_HINT =
  'Check that UpNote is running and the upnote:// protocol handler is registered. ' +
  'If UpNote is running as administrator it ignores links from normal programs: quit it and reopen it normally.';

/** Error result for a create whose note never showed up in UpNote's database. */
function noteNotConfirmed(what: string) {
  return {
    content: [{
      type: 'text' as const,
      text: `Could not confirm that ${what} was created: it did not appear in UpNote's database in time, and no content was written. ` +
        `Check UpNote before retrying, so a late note is not duplicated. ${PROTOCOL_HINT}`,
    }],
    isError: true,
  };
}

// UpNote stores a note's text as "title\nbody" and re-derives the title from the
// first line whenever it re-saves, so the title must lead the text we write.
function toNoteText(title: string, markdown: string): { plainText: string; summary: string | null } {
  const body = markdown.replace(/[#*_`~>\-[\]]/g, ' ').replace(/\s+/g, ' ').trim();
  return { plainText: `${title}\n${body}`, summary: body.substring(0, 150) || null };
}

// Wait for UpNote to write a just-created note to SQLite (typically < 500 ms).
// The timeout starts here, after the link was sent, because sending blocks.
// Returns null on timeout, which usually means UpNote never received the URL.
async function waitForNoteToAppear(title: string, since: number): Promise<string | null> {
  const poll = timeoutMs('UPNOTE_APPEAR_POLL_MS', 150);
  const deadline = Date.now() + timeoutMs('UPNOTE_APPEAR_TIMEOUT_MS', 6000);
  while (Date.now() < deadline) {
    await new Promise<void>((r) => setTimeout(r, poll));
    const noteId = findRecentNoteByTitle(title, since - 1000);
    if (noteId) return noteId;
  }
  return null;
}

// Create a note via URL scheme, wait for UpNote to write AND sync it to Firebase
// (synced=0->1), then write HTML - mirroring the "update" sync path that
// upnote_edit_note uses, which reliably reads from SQLite rather than memory.
async function createNoteWithHtml(
  title: string,
  fullHtml: string,
  plainText: string,
  summary: string | null,
  newWindow: boolean
): Promise<CreateResult> {
  const since = Date.now();
  createNote({ title, newWindow });

  // Phase 1 - wait for UpNote to write the new note to SQLite
  const noteId = await waitForNoteToAppear(title, since);
  if (!noteId) return { noteId: null, syncConfirmed: false };

  // Phase 2 - wait for UpNote's initial Firebase upload to finish (synced=0->1).
  // Writing after synced=1 ensures UpNote treats our write as an "update" and
  // re-reads from SQLite (not memory) when it re-syncs. Writing *before* that
  // risks UpNote's next re-sync overwriting our content from stale in-memory
  // state, so whether we actually observed synced=1 is reported to the caller
  // rather than assumed.
  let syncConfirmed = false;
  const syncPoll = timeoutMs('UPNOTE_SYNC_POLL_MS', 400);
  const syncDeadline = Date.now() + timeoutMs('UPNOTE_SYNC_TIMEOUT_MS', 8000);
  while (Date.now() < syncDeadline) {
    await new Promise<void>((r) => setTimeout(r, syncPoll));
    const row = getNote(noteId);
    if (row?.synced === 1) { syncConfirmed = true; break; }
  }

  writeNote(noteId, { html: fullHtml, text: plainText, title, summary });
  openNote({ noteId });
  return { noteId, syncConfirmed };
}

export function registerTools(server: McpServer): void {
  // --- READ TOOLS ---

  server.tool(
    'upnote_list_notebooks',
    'List all UpNote notebooks with their note counts and sub-notebook IDs. Works even when UpNote is closed.',
    {},
    async () => {
      const notebooks = listNotebooks();
      return {
        content: [{ type: 'text', text: JSON.stringify(notebooks, null, 2) }],
      };
    }
  );

  server.tool(
    'upnote_list_notes',
    'List notes from UpNote, optionally filtered by notebook ID or tag name. Returns id, title, summary, and timestamps. Note: notes created via upnote_create_note may not appear immediately — UpNote must write them to its local database first (give it a few seconds with focus).',
    {
      notebookId: z.string().optional().describe('Filter by notebook ID'),
      tag: z.string().optional().describe('Filter by tag name'),
      limit: z.number().int().min(1).max(500).optional().default(50).describe('Maximum notes to return'),
      offset: z.number().int().min(0).optional().default(0).describe('Skip first N notes'),
    },
    async (params) => {
      const notes = listNotes(params);
      return {
        content: [{ type: 'text', text: JSON.stringify(notes, null, 2) }],
      };
    }
  );

  server.tool(
    'upnote_search_notes',
    'Search UpNote notes by title or content text. Returns matching note summaries with IDs. Note: queries the local SQLite database — notes created via upnote_create_note may not appear for a few seconds until UpNote flushes them to disk. Existing notes always return immediately.',
    {
      query: z.string().min(1).describe('Search query string'),
      limit: z.number().int().min(1).max(100).optional().default(20).describe('Maximum results'),
    },
    async (params) => {
      const results = searchNotes(params.query, params.limit);
      return {
        content: [{ type: 'text', text: JSON.stringify(results, null, 2) }],
      };
    }
  );

  server.tool(
    'upnote_get_note',
    'Get the full content of a specific UpNote note by ID. Returns title and content in Markdown format.',
    {
      noteId: z.string().min(1).describe('The note ID (from list or search)'),
      format: z.enum(['md', 'html', 'json']).optional().default('md').describe('Output format'),
    },
    async (params) => {
      const note = getNote(params.noteId);
      if (!note) {
        return {
          content: [{ type: 'text', text: `Note not found: ${params.noteId}` }],
          isError: true,
        };
      }

      let text: string;
      if (params.format === 'html') {
        text = note.html;
      } else if (params.format === 'json') {
        text = JSON.stringify(note, null, 2);
      } else {
        text = `# ${note.title}\n\n${htmlToMarkdown(note.html)}`;
      }

      return { content: [{ type: 'text', text }] };
    }
  );

  server.tool(
    'upnote_list_tags',
    'List all UpNote tags with their note counts.',
    {},
    async () => {
      const tags = listTags();
      return {
        content: [{ type: 'text', text: JSON.stringify(tags, null, 2) }],
      };
    }
  );

  server.tool(
    'upnote_get_bookmarked',
    'Get all bookmarked or pinned UpNote notes.',
    {},
    async () => {
      const notes = getBookmarked();
      return {
        content: [{ type: 'text', text: JSON.stringify(notes, null, 2) }],
      };
    }
  );

  server.tool(
    'upnote_list_templates',
    'List all UpNote note templates.',
    {},
    async () => {
      const templates = listTemplates();
      return {
        content: [{ type: 'text', text: JSON.stringify(templates, null, 2) }],
      };
    }
  );

  // --- WRITE TOOLS ---

  server.tool(
    'upnote_create_note',
    'Create a new note in UpNote with optional Markdown content and optional notebook assignment. If markdownContent is provided, the note is created via URL scheme then the Markdown is converted to rich HTML and written directly to the database — returns the note ID so you can reference it immediately. If notebookId is provided the note is assigned to that notebook. Requires UpNote to be running.',
    {
      title: z.string().min(1).describe('Note title'),
      markdownContent: z.string().optional().describe('Note body in Markdown format. Will be rendered as rich text in UpNote.'),
      notebookId: z.string().optional().describe('Notebook ID to assign the note to. Use upnote_list_notebooks to find IDs.'),
      newWindow: z.boolean().optional().default(false).describe('Open in a new UpNote window'),
    },
    async (params) => {
      if (!params.markdownContent) {
        const since = Date.now();
        createNote({ title: params.title, newWindow: params.newWindow });
        const createdId = await waitForNoteToAppear(params.title, since);
        if (!createdId) return noteNotConfirmed(`note "${params.title}"`);

        if (params.notebookId) {
          try {
            assignNoteToNotebook(createdId, params.notebookId);
            openNotebook(params.notebookId);
          } catch (err) {
            return {
              content: [{ type: 'text', text: `Created note "${params.title}" in UpNote. Note ID: ${createdId}. Warning: could not assign it to notebook ${params.notebookId}: ${(err as Error).message}` }],
            };
          }
        }
        return {
          content: [{ type: 'text', text: `Created note "${params.title}" in UpNote. Note ID: ${createdId}.` }],
        };
      }

      const newHtml = await markdownToHtml(params.markdownContent);
      const fullHtml = `<h2>${params.title}</h2>\n${newHtml}`;
      const { plainText, summary } = toNoteText(params.title, params.markdownContent);

      const { noteId, syncConfirmed } = await createNoteWithHtml(params.title, fullHtml, plainText, summary, params.newWindow ?? false);

      if (!noteId) return noteNotConfirmed(`note "${params.title}"`);

      const syncWarning = syncConfirmed
        ? ''
        : ' Warning: UpNote sync could not be confirmed before the content was written, so the formatting may be overwritten on the next sync — verify with upnote_get_note.';

      if (params.notebookId) {
        try {
          assignNoteToNotebook(noteId, params.notebookId);
          openNotebook(params.notebookId);
        } catch (err) {
          return {
            content: [{ type: 'text', text: `Created note "${params.title}" with Markdown content. Note ID: ${noteId}.${syncWarning} Warning: could not assign to notebook ${params.notebookId}: ${(err as Error).message}` }],
          };
        }
        return {
          content: [{ type: 'text', text: `Created note "${params.title}" with Markdown content and assigned to notebook ${params.notebookId}. Note ID: ${noteId}.${syncWarning}` }],
        };
      }

      return {
        content: [{ type: 'text', text: `Created note "${params.title}" with Markdown content. Note ID: ${noteId}.${syncWarning}` }],
      };
    }
  );

  server.tool(
    'upnote_move_to_trash',
    'Move a note to the UpNote trash.',
    {
      noteId: z.string().min(1).describe('Note ID to move to trash'),
    },
    async (params) => {
      const { execSync } = await import('child_process');
      const url = `upnote://x-callback-url/note/moveToTrash?noteId=${encodeURIComponent(params.noteId)}`;
      const escaped = url.replace(/'/g, "''");
      execSync(`powershell -NoProfile -Command "Start-Process '${escaped}'"`, { stdio: 'ignore' });

      // Start-Process reports success as soon as the OS accepts the URL, even if
      // UpNote never acted on it - so confirm against the database rather than
      // reporting success on a dispatch that may have been dropped.
      const poll = timeoutMs('UPNOTE_TRASH_POLL_MS', 300);
      const deadline = Date.now() + timeoutMs('UPNOTE_TRASH_TIMEOUT_MS', 4000);
      while (Date.now() < deadline) {
        await new Promise<void>((r) => setTimeout(r, poll));
        const row = getNote(params.noteId);
        if (!row || row.trashed === 1) {
          return { content: [{ type: 'text', text: `Moved note ${params.noteId} to trash.` }] };
        }
      }

      return {
        content: [{ type: 'text', text: `Sent note ${params.noteId} to trash, but could not confirm it was trashed. ${PROTOCOL_HINT}` }],
      };
    }
  );

  server.tool(
    'upnote_edit_note',
    'Edit an existing UpNote note in-place (experimental: writes to SQLite, sets synced=0, UpNote syncs on focus). Use safe=true to create a replacement note instead.',
    {
      noteId: z.string().min(1).describe('Note ID to edit'),
      markdownContent: z.string().min(1).describe('New note content in Markdown'),
      safe: z.boolean().optional().default(false).describe('If true, creates a new note instead of editing in-place'),
    },
    async (params) => {
      const existing = getNote(params.noteId);
      if (!existing) {
        return {
          content: [{ type: 'text', text: `Note not found: ${params.noteId}` }],
          isError: true,
        };
      }

      const newHtml = await markdownToHtml(params.markdownContent);
      const fullHtml = `<h2>${existing.title}</h2>\n${newHtml}`;
      const { plainText, summary } = toNoteText(existing.title, params.markdownContent);

      if (params.safe) {
        const { noteId, syncConfirmed } = await createNoteWithHtml(existing.title, fullHtml, plainText, summary, false);

        if (!noteId) {
          return noteNotConfirmed(`replacement note "${existing.title}" (original ${params.noteId} is unchanged)`);
        }

        const warning = syncConfirmed
          ? ''
          : ' Warning: UpNote sync could not be confirmed before the content was written, so the formatting may be overwritten on the next sync — verify with upnote_get_note.';

        return {
          content: [{ type: 'text', text: `Created replacement note "${existing.title}" with Markdown content. Note ID: ${noteId}. Original (${params.noteId}) preserved.${warning}` }],
        };
      }

      writeNote(params.noteId, { html: fullHtml, text: plainText, title: existing.title, summary });
      openNote({ noteId: params.noteId });

      return {
        content: [{ type: 'text', text: `Updated note "${existing.title}". UpNote will sync changes on focus.` }],
      };
    }
  );

  server.tool(
    'upnote_open_note',
    'Open a specific note in the UpNote desktop app.',
    {
      noteId: z.string().min(1).describe('Note ID to open'),
      newWindow: z.boolean().optional().default(false),
    },
    async (params) => {
      openNote(params);
      return { content: [{ type: 'text', text: `Opening note ${params.noteId} in UpNote.` }] };
    }
  );

  server.tool(
    'upnote_create_notebook',
    'Create a new notebook in UpNote.',
    {
      title: z.string().min(1).describe('Notebook title'),
    },
    async (params) => {
      createNotebook(params.title);
      return { content: [{ type: 'text', text: `Created notebook "${params.title}" in UpNote.` }] };
    }
  );

  server.tool(
    'upnote_open_notebook',
    'Open a notebook in the UpNote desktop app.',
    {
      notebookId: z.string().min(1).describe('Notebook ID to open'),
    },
    async (params) => {
      openNotebook(params.notebookId);
      return { content: [{ type: 'text', text: `Opening notebook ${params.notebookId} in UpNote.` }] };
    }
  );

  server.tool(
    'upnote_search_ui',
    'Open UpNote and trigger a search query in the UI. Note: the search URL scheme was removed in UpNote v1101; this may open UpNote without the query pre-filled.',
    {
      query: z.string().min(1).describe('Search query'),
    },
    async (params) => {
      searchUi(params.query);
      return { content: [{ type: 'text', text: `Searching UpNote for "${params.query}".` }] };
    }
  );

  server.tool(
    'upnote_view_tag',
    'Open a tag view in UpNote to show all notes with that tag.',
    {
      tagName: z.string().min(1).describe('Tag name to view'),
    },
    async (params) => {
      viewTag(params.tagName);
      return { content: [{ type: 'text', text: `Opening tag "${params.tagName}" in UpNote.` }] };
    }
  );

  server.tool(
    'upnote_view_filter',
    'Open a saved filter in UpNote (e.g., "today", "week", "month").',
    {
      filterId: z.string().min(1).describe('Filter ID to open'),
    },
    async (params) => {
      viewFilter(params.filterId);
      return { content: [{ type: 'text', text: `Opening filter "${params.filterId}" in UpNote.` }] };
    }
  );

  server.tool(
    'upnote_move_note',
    'Move a note to a different notebook. Removes it from all current notebooks and adds it to the target. Use upnote_list_notebooks to find notebook IDs.',
    {
      noteId: z.string().min(1).describe('Note ID to move'),
      notebookId: z.string().min(1).describe('Target notebook ID'),
    },
    async (params) => {
      try {
        moveNoteToNotebook(params.noteId, params.notebookId);
        openNotebook(params.notebookId);
        return {
          content: [{ type: 'text', text: `Moved note ${params.noteId} to notebook ${params.notebookId}. UpNote will sync on focus.` }],
        };
      } catch (err) {
        return {
          content: [{ type: 'text', text: `Failed to move note: ${(err as Error).message}` }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    'upnote_delete_note',
    'Permanently delete a note that is already in the trash. The note MUST be in the trash first — use upnote_move_to_trash before calling this. This action is irreversible.',
    {
      noteId: z.string().min(1).describe('Note ID to permanently delete (must already be in trash)'),
    },
    async (params) => {
      try {
        permanentlyDeleteNote(params.noteId);
        return {
          content: [{ type: 'text', text: `Permanently deleted note ${params.noteId}.` }],
        };
      } catch (err) {
        return {
          content: [{ type: 'text', text: `Failed to delete note: ${(err as Error).message}` }],
          isError: true,
        };
      }
    }
  );

  server.tool(
    'upnote_diagnose',
    'Report the health of the UpNote integration: database location, UpNote dataVersion, schema compatibility, and whether the adapter can actually read the database. Call this first when other UpNote tools misbehave.',
    {},
    async () => {
      const lines: string[] = [];

      const dataVersion = getDataVersion();
      lines.push(`UpNote dataVersion: ${dataVersion === -1 ? 'unreadable' : dataVersion}`);
      lines.push(`Known-good dataVersions: ${KNOWN_DATA_VERSIONS.join(', ')}`);
      if (dataVersion !== -1 && !KNOWN_DATA_VERSIONS.includes(dataVersion)) {
        lines.push('Note: this dataVersion has not been validated. Compatibility is checked per-column, so tools may still work.');
      }

      try {
        lines.push(`Database: ${getDbPath()}`);
      } catch (err) {
        lines.push(`Database: NOT FOUND - ${(err as Error).message}`);
      }

      // The read path runs the schema capability check, so this doubles as the
      // compatibility probe: if the schema drifted, this is where it surfaces.
      try {
        const notebooks = listNotebooks();
        lines.push('Schema check: OK');
        lines.push(`Read probe: OK (${notebooks.length} notebook(s) visible)`);
      } catch (err) {
        lines.push(`Schema check: FAILED - ${(err as Error).message}`);
      }

      return { content: [{ type: 'text', text: lines.join('\n') }] };
    }
  );
}
