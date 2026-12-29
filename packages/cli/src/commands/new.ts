import type { Command } from 'commander';
import { createNoteVerified } from '@upnote/core';

export function registerNewCommand(program: Command): void {
  program
    .command('new')
    .description('Create a new note in UpNote')
    .requiredOption('--title <title>', 'Note title')
    .option('--notebook <id>', 'Target notebook ID')
    .option('--content <markdown>', 'Note content in Markdown')
    .option('--new-window', 'Open note in a new window')
    .action(async (opts: { title: string; notebook?: string; content?: string; newWindow?: boolean }) => {
      try {
        const result = await createNoteVerified({
          title: opts.title,
          markdown: opts.content,
          notebookId: opts.notebook,
          newWindow: opts.newWindow,
        });
        console.log(`Created note "${result.title}" in UpNote (id: ${result.noteId}).`);
        console.log(result.status === 'synced' ? 'UpNote uploaded it.' : 'Saved on this PC; the upload was not confirmed in time.');
        for (const warning of result.warnings) console.warn(`Warning: ${warning}`);
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 1;
      }
    });
}
