/// <reference path="./domino.d.ts" />
import domino from '@mixmark-io/domino';
import { htmlToMarkdown } from './html.js';
import type { NoteContent } from './types.js';

const BLOCK_TAGS = new Set([
  'ADDRESS', 'BLOCKQUOTE', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HR', 'LI', 'OL', 'P', 'PRE',
  'TABLE', 'TBODY', 'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL',
]);
const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const SUMMARY_LENGTH = 150;

/** Text that reads as one line: its text nodes, and what it sits in. */
interface TextRun {
  nodes: Text[];
  cell: Element | null;
  preformatted: boolean;
}

function parseBody(html: string): HTMLElement {
  return domino.createDocument(`<!DOCTYPE html><html><body>${html}</body></html>`).body;
}

/** Split a note into lines, skipping parts UpNote marks as non-editable (formulas). */
function collectRuns(body: HTMLElement): TextRun[] {
  const runs: TextRun[] = [];
  let open: TextRun | null = null;

  const visit = (parent: Node, cell: Element | null, preformatted: boolean): void => {
    for (const child of Array.from(parent.childNodes)) {
      if (child.nodeType === TEXT_NODE) {
        if (!open) {
          open = { nodes: [], cell, preformatted };
          runs.push(open);
        }
        open.nodes.push(child as Text);
        continue;
      }
      if (child.nodeType !== ELEMENT_NODE) continue;
      const element = child as Element;
      if (element.getAttribute('data-non-editable') === 'true') continue;
      const isBlock = BLOCK_TAGS.has(element.tagName);
      if (isBlock || element.tagName === 'BR') open = null;
      const isCell = element.tagName === 'TD' || element.tagName === 'TH';
      visit(element, isCell ? element : cell, preformatted || element.tagName === 'PRE');
      if (isBlock) open = null;
    }
  };
  visit(body, null, false);
  return runs;
}

const runText = (run: TextRun): string => run.nodes.map((n) => n.data).join('');

function toPlainText(html: string): string {
  const lines: string[] = [];
  let lastCell: Element | null = null;
  for (const run of collectRuns(parseBody(html))) {
    const raw = runText(run).replace(/\u00a0/g, ' ');
    const text = run.preformatted ? raw.replace(/\s+$/, '') : raw.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const sameRow = run.cell && lastCell && run.cell !== lastCell && run.cell.parentNode === lastCell.parentNode;
    if (sameRow) lines.push(`${lines.pop()}\t${text}`);
    else lines.push(text);
    lastCell = run.cell;
  }
  return lines.join('\n');
}

/**
 * Work out the columns UpNote keeps alongside a note's HTML. Its text is one
 * line per block with the title first; UpNote re-reads the title from there.
 */
export function describeNote(html: string): NoteContent {
  const text = toPlainText(html);
  const [title = '', ...body] = text.split('\n');
  const summary = body.join(' ').replace(/\s+/g, ' ').trim().slice(0, SUMMARY_LENGTH);
  return { html, title, text, summary: summary || null, hasTodo: /data-checked="false"/.test(html) ? 1 : 0 };
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const withoutSpaces = (text: string): string => text.replace(/[\s\u00a0]+/g, '');

/** Lines of `expectedHtml` that a note's saved text does not contain. Spacing is ignored. */
export function findMissingLines(expectedHtml: string, savedText: string): string[] {
  const saved = withoutSpaces(savedText);
  return toPlainText(expectedHtml).split(/[\n\t]/).filter((line) => !saved.includes(withoutSpaces(line)));
}

export function buildNoteHtml(title: string, bodyHtml: string): string {
  return title ? `<h2>${escapeHtml(title)}</h2>\n${bodyHtml}` : bodyHtml;
}

const comparable = (text: string): string => text.replace(/[\\*_`]/g, '').replace(/\s+/g, ' ').trim();

/** Drop leading headings that repeat the title, which is stored separately. */
export function stripLeadingTitle(markdown: string, title: string): string {
  if (!title) return markdown;
  let rest = markdown;
  for (;;) {
    const heading = /^\s*#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*(?:\r?\n|$)/.exec(rest);
    if (!heading || comparable(heading[1]) !== comparable(title)) return rest.replace(/^(\s*\n)+/, '');
    rest = rest.slice(heading[0].length);
  }
}

export function noteToMarkdown(note: { title: string; html: string }): string {
  const markdown = htmlToMarkdown(note.html);
  // A note's first line is its title whatever tag holds it, so show it only once.
  const [first = '', ...others] = markdown.split('\n');
  const repeatsTitle = comparable(first.replace(/^#{1,6}\s+/, '')) === comparable(note.title);
  const body = repeatsTitle ? others.join('\n').replace(/^\n+/, '') : markdown;
  return `# ${note.title}\n\n${body}`;
}

const LOSS_CHECKS: ReadonlyArray<readonly [selector: string, label: string]> = [
  ['img', 'image(s)'],
  ['[data-file-id], [data-upnote-file-preview], [data-upnote-file-display], audio, video, iframe', 'attachment(s)'],
  ['[data-upnote-formula]', 'formula(s)'],
];

/** Things in a note that Markdown cannot carry, so a whole-note rewrite would delete them. */
export function findContentLoss(html: string): string[] {
  const body = parseBody(html);
  const losses = LOSS_CHECKS
    .map(([selector, label]) => ({ label, count: body.querySelectorAll(selector).length }))
    .filter(({ count }) => count > 0)
    .map(({ label, count }) => `${count} ${label}`);
  const merged = Array.from(body.querySelectorAll('td, th'))
    .filter((c) => Number(c.getAttribute('colspan') ?? 1) > 1 || Number(c.getAttribute('rowspan') ?? 1) > 1).length;
  return merged > 0 ? [...losses, `${merged} merged table cell(s)`] : losses;
}

export function hasTextColors(html: string): boolean {
  return /style="[^"]*(?:color|background)/i.test(html);
}

function findMatches(text: string, find: string): number[] {
  const haystack = text.replace(/\u00a0/g, ' ');
  const needle = find.replace(/\u00a0/g, ' ');
  const starts: number[] = [];
  for (let i = haystack.indexOf(needle); i !== -1; i = haystack.indexOf(needle, i + needle.length)) starts.push(i);
  return starts;
}

/** Replace one match in a run whose text may be split over several formatted pieces. */
function replaceInRun(run: TextRun, start: number, length: number, replacement: string): void {
  let offset = 0;
  let inserted = false;
  for (const node of run.nodes) {
    const from = Math.max(start - offset, 0);
    const to = Math.min(start + length - offset, node.data.length);
    offset += node.data.length;
    if (from >= to) continue;
    node.data = node.data.slice(0, from) + (inserted ? '' : replacement) + node.data.slice(to);
    inserted = true;
  }
}

/**
 * Replace exact visible text inside a note, leaving all other markup in place.
 * With several matches and no `replaceAll`, reports the count and changes nothing.
 */
export function replaceTextInHtml(
  html: string, find: string, replacement: string, replaceAll: boolean
): { html: string; count: number } {
  const body = parseBody(html);
  const matches = collectRuns(body).map((run) => ({ run, starts: findMatches(runText(run), find) }));
  const count = matches.reduce((sum, m) => sum + m.starts.length, 0);
  if (count === 0 || (count > 1 && !replaceAll)) return { html, count };

  for (const { run, starts } of matches) {
    // Last match first, so earlier positions stay valid.
    for (const start of [...starts].reverse()) replaceInRun(run, start, find.length, replacement);
  }
  return { html: body.innerHTML, count };
}
