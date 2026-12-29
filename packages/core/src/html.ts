/// <reference path="./domino.d.ts" />
import domino from '@mixmark-io/domino';
import TurndownService from 'turndown';
import { Marked } from 'marked';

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

// Markdown has no underline, but a bare tag passes through unchanged.
turndown.addRule('underline', {
  filter: 'u',
  replacement: (content) => (content ? `<u>${content}</u>` : ''),
});

// Text that looks like a tag or an entity must stay text when it is read back.
const escapeMarkdown = turndown.escape.bind(turndown);
turndown.escape = (text) => escapeMarkdown(text).replace(/<(?=[a-z/!?])|&(?=#?\w+;)/gi, '\\$&');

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

// Any tag except bare ones that Markdown has no syntax for, and the checkbox that marked itself writes.
const DISALLOWED_TAG = /<(?!\/?(?:u|br|sub|sup|mark) *\/?>|input (?:checked="" )?disabled="" type="checkbox">)/gi;
// Addresses starting with two slashes name another server; in a desktop app, maybe a file share.
const SAFE_URL = /^(?![\\/]{2})(?:https?:|mailto:|tel:|upnote:|[^:]*$|[^:/?#]*[/?#])/i;

// Browsers ignore control characters and spaces that could hide a scheme or slashes.
// They also decode entities such as &#47; first, so check what they would see.
function isSafeUrl(url: string): boolean {
  const link = domino.createDocument(`<a href="${url.replace(/"/g, '&quot;')}"></a>`).querySelector('a');
  return SAFE_URL.test((link?.getAttribute('href') ?? '').replace(/[\u0000-\u0020]/g, ''));
}

const escapeAttribute = (text: string): string => text
  .replace(/&(?!#?\w+;)/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function encodeAddress(href: string): string {
  try {
    return encodeURI(href).replace(/%25/g, '%');
  } catch {
    return '#'; // Not valid Unicode, so not a usable address.
  }
}

// Notes often hold text copied from elsewhere, so raw HTML in Markdown is shown
// as text, and links that could run code lose their address.
const showTagsAsText = (html: string): string => html.replace(DISALLOWED_TAG, '&lt;');
const marked = new Marked({
  renderer: {
    // marked's own version leaves quotes in the description, which can add attributes.
    image({ href, title, text, tokens }) {
      const alt = tokens ? this.parser.parseInline(tokens, this.parser.textRenderer) : text;
      const titleAttribute = title ? ` title="${escapeAttribute(title)}"` : '';
      return `<img src="${escapeAttribute(encodeAddress(href))}" alt="${escapeAttribute(alt)}"${titleAttribute}>`;
    },
  },
  walkTokens: (token) => {
    if (token.type === 'html') token.text = showTagsAsText(token.text);
    // marked prints "escaped" text as it is, for example inside a raw <pre>.
    if (token.type === 'text' && token.escaped) token.text = showTagsAsText(token.text);
    if ((token.type === 'link' || token.type === 'image') && !isSafeUrl(token.href)) token.href = '#';
  },
});

/** True when Markdown holds raw tags or unsafe addresses, which UpNote's own converter drops or lets through. */
export function needsFiltering(markdown: string): boolean {
  let found = false;
  marked.walkTokens(new Marked().lexer(markdown), (token) => {
    if (token.type === 'html' && showTagsAsText(token.text) !== token.text) found = true;
    if ((token.type === 'link' || token.type === 'image') && !isSafeUrl(token.href)) found = true;
  });
  return found;
}

export async function markdownToHtml(markdown: string): Promise<string> {
  if (!markdown) return '';
  const html = await marked.parse(markdown);
  // Checkboxes only work in UpNote as checklist items, not as form inputs.
  return html.replace(
    /<li>(\s*(?:<p>)?)<input ([^>]*)type="checkbox"[^>]*>\s*/g,
    (_match, lead: string, attributes: string) => `<li data-checked="${attributes.includes('checked')}">${lead}`
  );
}
