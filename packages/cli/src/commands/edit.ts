import type { Command } from 'commander';
import { createNoteVerified, editNote, getNote } from '@upnote/core';

export function registerEditCommand(program: Command): void {
  program
    .command('edit <noteId>')
    .description('Replace the body of a note, keeping its ID, title and notebooks')
    .requiredOption('--content <markdown>', 'New note content in Markdown')
    .option('--safe', 'Safe mode: create a separate new note instead of editing in-place')
    .option('--allow-loss', 'Allow the edit to delete images, attachments and formulas')
    .action(async (noteId: string, opts: { content: string; safe?: boolean; allowLoss?: boolean }) => {
      try {
        const existing = getNote(noteId);
        if (!existing) throw new Error(`Note not found: ${noteId}`);
        const result = opts.safe
          ? await createNoteVerified({ title: existing.title || 'Untitled', markdown: opts.content })
          : await editNote(noteId, opts.content, { allowLoss: opts.allowLoss });

        console.log(`${opts.safe ? 'Created separate note' : 'Updated note'} "${result.title}" (id: ${result.noteId}).`);
        console.log(result.status === 'synced' ? 'UpNote uploaded it.' : 'Saved on this PC; the upload was not confirmed in time.');
        for (const warning of result.warnings) console.warn(`Warning: ${warning}`);
        if (result.backupPath) console.log(`Previous version: ${result.backupPath}`);
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 1;
      }
    });
}
