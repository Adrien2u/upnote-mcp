import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  appendToNote,
  createNotebookVerified,
  createNoteVerified,
  editNote,
  getNote,
  moveNote,
  permanentlyDeleteNote,
  replaceInNote,
  trashNote,
  type SaveResult,
} from '@upnote/core';

interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

/** Run a change and report its real outcome; any failure becomes an error result. */
async function report(change: () => Promise<string>): Promise<ToolResult> {
  try {
    return { content: [{ type: 'text', text: await change() }] };
  } catch (err) {
    return { content: [{ type: 'text', text: (err as Error).message }], isError: true };
  }
}

function describeSave(action: string, result: SaveResult): string {
  const sync = result.status === 'synced'
    ? 'UpNote saved and uploaded it.'
    : 'UpNote saved it on this PC, but the upload was not confirmed in time. Do not repeat the change; ' +
      'check later with upnote_diagnose.';
  return [
    `${action} Note ID: ${result.noteId}. Revision: ${result.revision ?? 'none'}.`,
    sync,
    ...result.warnings.map((w) => `Warning: ${w}`),
    ...(result.backupPath ? [`Previous version: ${result.backupPath}`] : []),
  ].join('\n');
}

const noteId = z.string().min(1).describe('Note ID (from list or search)');
const expectedRevision = z.number().int().optional()
  .describe('Revision from upnote_get_note. If the note has changed since, the edit is refused instead of overwriting it.');

export function registerWriteTools(server: McpServer): void {
  server.tool(
    'upnote_create_note',
    'Create a new note in UpNote with optional Markdown content and notebook, and confirm it was saved. Returns the note ID. Requires UpNote to be running.',
    {
      title: z.string().min(1).describe('Note title'),
      markdownContent: z.string().optional().describe('Note body in Markdown. Leave the title out; it is added for you.'),
      notebookId: z.string().optional().describe('Notebook ID to create the note in. Use upnote_list_notebooks to find IDs.'),
      newWindow: z.boolean().optional().default(false).describe('Open in a new UpNote window'),
    },
    (params) => report(async () => {
      const result = await createNoteVerified({
        title: params.title, markdown: params.markdownContent, notebookId: params.notebookId, newWindow: params.newWindow,
      });
      return describeSave(`Created note "${result.title}".`, result);
    })
  );

  server.tool(
    'upnote_edit_note',
    'Replace the whole body of an existing note with new Markdown. The note keeps its ID, title, notebooks and links. For small changes prefer upnote_append_to_note or upnote_replace_in_note, which keep all existing formatting. The result is checked, and an error means the edit did not go through as asked. Takes about 5 seconds; UpNote must be running.',
    {
      noteId,
      markdownContent: z.string().min(1).describe('The complete new body in Markdown; anything left out is removed. A leading heading that repeats the title is dropped.'),
      expectedRevision,
      allowLoss: z.boolean().optional().default(false)
        .describe('Allow the rewrite to delete images, attachments, formulas or merged table cells. Refused otherwise.'),
      safe: z.boolean().optional().default(false).describe('If true, leaves the note alone and creates a separate new note with this content'),
    },
    (params) => report(async () => {
      if (params.safe) {
        const existing = getNote(params.noteId);
        if (!existing) throw new Error(`Note not found: ${params.noteId}`);
        const copy = await createNoteVerified({ title: existing.title || 'Untitled', markdown: params.markdownContent });
        return describeSave(`Created a separate note "${copy.title}"; the original (${params.noteId}) is unchanged.`, copy);
      }
      const result = await editNote(params.noteId, params.markdownContent, {
        expectedRevision: params.expectedRevision, allowLoss: params.allowLoss,
      });
      return describeSave(`Updated note "${result.title}".`, result);
    })
  );

  server.tool(
    'upnote_append_to_note',
    'Add Markdown to the end of an existing note. Everything already in the note, including images and formatting, stays as it is. UpNote must be running.',
    {
      noteId,
      markdownContent: z.string().min(1).describe('Markdown to add at the end'),
      expectedRevision,
    },
    (params) => report(async () => {
      const result = await appendToNote(params.noteId, params.markdownContent, { expectedRevision: params.expectedRevision });
      return describeSave(`Added to note "${result.title}".`, result);
    })
  );

  server.tool(
    'upnote_replace_in_note',
    'Find exact text in an existing note and replace it, keeping all other content and formatting. Matches visible text within one line or paragraph, case-sensitive. Fails if the text is missing, or appears more than once without replaceAll. UpNote must be running.',
    {
      noteId,
      find: z.string().min(1).describe('Exact visible text to find, without Markdown symbols or line breaks'),
      replace: z.string().describe('Plain text to put in its place; empty deletes the match'),
      replaceAll: z.boolean().optional().default(false).describe('Replace every match instead of requiring exactly one'),
      expectedRevision,
    },
    (params) => report(async () => {
      const result = await replaceInNote(params.noteId, params.find, params.replace, {
        replaceAll: params.replaceAll, expectedRevision: params.expectedRevision,
      });
      return describeSave(`Replaced ${result.replaced} match(es) in note "${result.title}".`, result);
    })
  );

  server.tool(
    'upnote_move_to_trash',
    'Move a note to the UpNote trash and confirm it arrived. It can be restored in UpNote.',
    { noteId },
    (params) => report(async () => {
      await trashNote(params.noteId);
      return `Moved note ${params.noteId} to the Trash.`;
    })
  );

  server.tool(
    'upnote_move_note',
    'Move a note to a different notebook. UpNote offers no direct way, so this makes a checked copy in the target notebook and puts the original in the Trash: THE NOTE ID AND CREATION DATE CHANGE. Refused for notes with images or attachments, and notes that other notes link to.',
    {
      noteId,
      notebookId: z.string().min(1).describe('Target notebook ID (from upnote_list_notebooks)'),
    },
    (params) => report(async () => {
      const result = await moveNote(params.noteId, params.notebookId);
      return describeSave(`Moved note "${result.title}". Its ID changed from ${params.noteId}.`, result);
    })
  );

  server.tool(
    'upnote_delete_note',
    'Permanently delete a note that is already in the trash. The note MUST be in the trash first: use upnote_move_to_trash before calling this. This action is irreversible.',
    { noteId },
    (params) => report(async () => {
      permanentlyDeleteNote(params.noteId);
      return `Marked note ${params.noteId} as permanently deleted on this PC. UpNote may still show it in the Trash, ` +
        'and other devices keep it, until UpNote is next restarted here.';
    })
  );

  server.tool(
    'upnote_create_notebook',
    'Create a new notebook in UpNote and confirm it was saved. Returns the notebook ID.',
    { title: z.string().min(1).describe('Notebook title') },
    (params) => report(async () => {
      const id = await createNotebookVerified(params.title);
      return `Created notebook "${params.title}". Notebook ID: ${id}.`;
    })
  );
}
