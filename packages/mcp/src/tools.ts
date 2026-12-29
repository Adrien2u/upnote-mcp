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
  openNote,
  openNotebook,
  searchUi,
  viewTag,
  viewFilter,
  noteToMarkdown,
  getDbPath,
  getDataVersion,
  KNOWN_DATA_VERSIONS,
  isUpNoteRunning,
  isUpNoteElevated,
  countUnsyncedNotes,
  readSyncRejections,
} from '@upnote/core';
import { registerWriteTools } from './write-tools.js';

/** One diagnostic line; a check that fails reports why instead of hiding the rest. */
function probe(label: string, check: () => string): string {
  try {
    return `${label}: ${check()}`;
  } catch (err) {
    return `${label}: could not check - ${(err as Error).message}`;
  }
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
    'List notes from UpNote, optionally filtered by notebook ID or tag name. Returns id, title, summary, and timestamps.',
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
    'Search UpNote notes by title or content text. Returns matching note summaries with IDs.',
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
    'Get the full content of a specific UpNote note by ID. Returns title and content in Markdown format, plus the revision number to pass as expectedRevision when you edit it.',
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
        text = noteToMarkdown(note);
      }

      return {
        content: [
          { type: 'text', text },
          { type: 'text', text: `Revision: ${note.revision ?? 'none'}${note.trashed ? ' (this note is in the Trash)' : ''}` },
        ],
      };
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

  registerWriteTools(server);

  // --- UPNOTE WINDOW ---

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
    'Open UpNote and trigger a search query in the UI.',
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
    'upnote_diagnose',
    'Report the health of the UpNote integration: database location, UpNote dataVersion, schema compatibility, and whether the adapter can read the database, whether UpNote is running normally, and whether any notes are failing to sync. Call this first when other UpNote tools misbehave.',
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

      lines.push(probe('UpNote app', () => {
        if (!isUpNoteRunning()) return 'NOT RUNNING - reading works, but changes need it open';
        return isUpNoteElevated()
          ? 'running as administrator - it will ignore changes; quit it and reopen it normally'
          : 'running';
      }));
      lines.push(probe('Notes waiting to upload', () => String(countUnsyncedNotes())));
      lines.push(probe('Saves refused by UpNote\'s server (whole log)', () => {
        const rejections = readSyncRejections();
        if (!rejections) return 'no log found';
        return rejections.latest ? `${rejections.count}, latest ${rejections.latest}` : '0';
      }));

      return { content: [{ type: 'text', text: lines.join('\n') }] };
    }
  );
}
