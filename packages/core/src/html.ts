import TurndownService from 'turndown';
import { marked } from 'marked';

const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
});

// Preserve UpNote checkbox syntax
turndown.addRule('checkbox', {
  filter: (node) => node.nodeName === 'INPUT' && (node as HTMLInputElement).type === 'checkbox',
  replacement: (_content, node) => {
    const checked = (node as HTMLInputElement).checked;
    return checked ? '[x] ' : '[ ] ';
  },
});

// UpNote's own checklists: <li data-checked="true|false">
turndown.addRule('checklistItem', {
  filter: (node) => node.nodeName === 'LI' && node.hasAttribute('data-checked'),
  replacement: (content, node) => {
    const mark = (node as HTMLElement).getAttribute('data-checked') === 'true' ? 'x' : ' ';
    const body = content.trim().replace(/\n/g, '\n    ');
    return `- [${mark}] ${body}${node.nextSibling ? '\n' : ''}`;
  },
});

// UpNote's own code blocks have no inner <code>, which turndown needs.
turndown.addRule('upnoteCodeBlock', {
  filter: (node) => node.nodeName === 'PRE' && node.firstChild?.nodeName !== 'CODE',
  replacement: (_content, node) => {
    const code = (node.textContent ?? '').replace(/\n$/, '');
    const longestRun = Math.max(2, ...(code.match(/`+/g) ?? []).map((run) => run.length));
    const fence = '`'.repeat(longestRun + 1);
    return `\n\n${fence}${(node as HTMLElement).getAttribute('data-code-language') ?? ''}\n${code}\n${fence}\n\n`;
  },
});

turndown.addRule('strikethrough', {
  filter: (node) => ['S', 'DEL', 'STRIKE'].includes(node.nodeName),
  replacement: (content) => (content ? `~~${content}~~` : ''),
});

// Markdown has no underline, but passes this tag through unchanged.
turndown.keep(['u']);

turndown.addRule('tableCell', {
  filter: ['th', 'td'],
  replacement: (content) => ` ${content.trim().replace(/\s*\n\s*/g, '<br>').replace(/\|/g, '\\|')} |`,
});

turndown.addRule('tableRow', {
  filter: 'tr',
  replacement: (content, node) => {
    const table = (node as HTMLElement).closest('table');
    const isHeader = table?.querySelector('tr') === node;
    const columns = (node as HTMLTableRowElement).querySelectorAll('th, td').length;
    return `\n|${content}${isHeader ? `\n|${' --- |'.repeat(columns)}` : ''}`;
  },
});

turndown.addRule('tableSection', {
  filter: ['thead', 'tbody', 'tfoot'],
  replacement: (content) => content,
});

turndown.addRule('table', {
  filter: 'table',
  replacement: (content) => `\n\n${content.trim()}\n\n`,
});

export function htmlToMarkdown(html: string): string {
  if (!html) return '';
  return turndown.turndown(html);
}

export async function markdownToHtml(markdown: string): Promise<string> {
  if (!markdown) return '';
  const html = await marked(markdown);
  // Checkboxes only work in UpNote as checklist items, not as form inputs.
  return html.replace(
    /<li>(\s*(?:<p>)?)<input ([^>]*)type="checkbox"[^>]*>\s*/g,
    (_match, lead: string, attributes: string) => `<li data-checked="${attributes.includes('checked')}">${lead}`
  );
}
