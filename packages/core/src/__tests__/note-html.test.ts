import { describe, it, expect } from 'vitest';
import domino from '@mixmark-io/domino';
import {
  buildNoteHtml, describeNote, findContentLoss, noteToMarkdown, replaceTextInHtml, stripLeadingTitle,
} from '../note-html.js';
import { htmlToMarkdown, markdownToHtml } from '../html.js';

describe('describeNote', () => {
  it('derives title, text and summary the way UpNote stores them', () => {
    const html = '<h2>T</h2><div><div>Intro <b>bold</b></div><ul><li>\none\n</li><li>two</li></ul>' +
      '<table><tbody><tr><th>a</th><th>b</th></tr><tr><td>1</td><td>2</td></tr></tbody></table></div>';

    expect(describeNote(html)).toEqual({
      html, title: 'T', text: 'T\nIntro bold\none\ntwo\na\tb\n1\t2', summary: 'Intro bold one two a b 1 2', hasTodo: 0,
    });
  });

  it('flags open checkboxes and decodes entities', () => {
    const note = describeNote('<h2>A &amp; &lt;b&gt;</h2><ul><li data-checked="false">x</li></ul>');
    expect(note.title).toBe('A & <b>');
    expect(note.hasTodo).toBe(1);
  });

  it('keeps line breaks inside code blocks and treats <br> as a new line', () => {
    expect(describeNote('<h2>T</h2><pre>a\n  b</pre><div>c<br>d</div>').text).toBe('T\na\n  b\nc\nd');
  });
});

describe('title handling', () => {
  it('escapes the title', () => {
    expect(buildNoteHtml('A & <b>', '<p>x</p>')).toBe('<h2>A &amp; &lt;b&gt;</h2>\n<p>x</p>');
  });

  it('omits the heading when the note has no title', () => {
    expect(buildNoteHtml('', '<p>x</p>')).toBe('<p>x</p>');
  });

  it('strips repeated leading title headings but keeps other headings', () => {
    expect(stripLeadingTitle('# My_T\n\n## My\\_T\n\n## Body\n\nx', 'My_T')).toBe('## Body\n\nx');
  });

  it('does not strip a first paragraph that merely equals the title', () => {
    expect(stripLeadingTitle('Hello\n\nx', 'Hello')).toBe('Hello\n\nx');
  });

  it('shows the title once when a note is read, whatever tag holds it', () => {
    expect(noteToMarkdown({ title: 'T', html: '<h2>T</h2><p>x</p>' })).toBe('# T\n\nx');
    expect(noteToMarkdown({ title: 'T', html: '<div>T</div><div>x</div>' })).toBe('# T\n\nx');
  });
});

describe('read-then-edit round trip', () => {
  it('keeps title, checkboxes, tables, strikethrough, underline and code', async () => {
    const html = '<h2>T</h2><ul><li data-checked="true">done</li><li data-checked="false">open</li></ul>' +
      '<table><colgroup><col></colgroup><tbody><tr><th>a|x</th><th>b</th></tr><tr><td>1</td><td></td></tr></tbody></table>' +
      '<p><strike>old</strike> <u>under</u></p><pre data-code-language="js">let a = 1;\nlet b;</pre>';

    const markdown = noteToMarkdown({ title: 'T', html });
    const again = buildNoteHtml('T', await markdownToHtml(stripLeadingTitle(markdown, 'T')));

    expect(again.match(/<h\d>/g)).toHaveLength(1);
    expect(again).toMatch(/<li data-checked="true">\s*done/);
    expect(again).toMatch(/<li data-checked="false">\s*open/);
    expect(again).toMatch(/<th>a\|x<\/th>/);
    expect(again).toMatch(/<td>1<\/td>/);
    expect(again).toContain('<del>old</del>');
    expect(again).toContain('<u>under</u>');
    expect(again).toMatch(/language-js[^>]*>let a = 1;\nlet b;/);
    expect(noteToMarkdown({ title: 'T', html: again })).toBe(markdown);
  });

  it('writes checkboxes as UpNote checklists, not inert form inputs', async () => {
    const html = await markdownToHtml('- [ ] a\n- [x] b');
    expect(html).not.toContain('<input');
    expect(htmlToMarkdown(html)).toMatch(/- \[ \] a\n- \[x\] b/);
  });
});

describe('unsafe or literal HTML', () => {
  it('keeps text that looks like HTML as text through a read-then-edit', async () => {
    const html = '<p>use &lt;img src=x onerror=alert(1)&gt; and &amp;lt; or a &lt; b &amp; c</p>';
    expect((await markdownToHtml(htmlToMarkdown(html))).trim()).toBe(html);
  });

  it.each([
    '<img src=x onerror=alert(1)>', '<script>alert(1)</script>', 'a <b onclick="x()">b</b>', '<div>\n<iframe src="x"></iframe>\n</div>',
    '<kbd><img src=x onerror=alert(1) \n\n>', '<u onmouseover=x>y</u>', '<u\u00a0>y</u>', '<pre><svg/onload=x></pre>',
  ])('turns raw markup into text: %s', async (markdown) => {
    expect(await markdownToHtml(markdown)).not.toMatch(/<(img|script|iframe|svg|kbd|div|b|u|pre)[\s/>]/);
  });

  it('keeps plain tags Markdown has no syntax for, and code samples', async () => {
    expect(await markdownToHtml('<u>a</u> x<sub>2</sub>')).toContain('<u>a</u> x<sub>2</sub>');
    expect(await markdownToHtml('`<b>`')).toContain('<code>&lt;b&gt;</code>');
  });

  it.each(['javascript:alert(1)', 'JaVaScRiPt:x', 'javascript&#58;alert(1)', 'data:text/html,x', 'vbscript:x', 'file:///c:/x'])(
    'removes the address of a %s link', async (url) => {
      expect(await markdownToHtml(`[a](${url})`)).toContain('<a href="#">a</a>');
      expect(await markdownToHtml(`![a](${url})`)).toContain('src="#"');
    });

  it.each(['https://a.b/c?d=1:2', 'mailto:a@b.c', 'upnote://x-callback-url/openNote?noteId=1', '#top', 'page.html', '/a/b', 'https://a.b/?x=1&y=2:3', 'page?a=1&b=2:3'])(
    'keeps a %s link', async (url) => {
      expect(await markdownToHtml(`[a](${url})`)).toContain(`href="${url}"`);
    });

  // Checks what a browser would build, not which characters were used.
  const PAYLOAD = 'x" onerror="alert(1)';
  const CONTEXTS: Array<[string, string]> = [
    ['image description', `![${PAYLOAD}](y.png)`],
    ['code in an image description', `![\`${PAYLOAD}\`](y.png)`],
    ['emphasis in an image description', `![*${PAYLOAD}*](y.png)`],
    ['reference image', `![${PAYLOAD}][r]\n\n[r]: y.png`],
    ['image inside a link', `[![${PAYLOAD}](y.png)](https://a.b)`],
    ['image title', `![a](y.png '${PAYLOAD}')`],
    ['link title', `[a](y '${PAYLOAD}')`],
    ['image address', `![a](<y.png${PAYLOAD}>)`],
    ['link address', `[a](<y${PAYLOAD}>)`],
    ['code language', `\`\`\`${PAYLOAD}\ncode\n\`\`\``],
    ['heading', `# ${PAYLOAD} <img src=x onerror=alert(1)>`],
    ['table cell', `| ${PAYLOAD} |\n|---|\n| <img src=x onerror=alert(1)> |`],
    ['checkbox', `- [ ] ${PAYLOAD} <img src=x onerror=alert(1)>`],
    ['autolink', `<https://a.b/${PAYLOAD}>`],
  ];
  it.each(CONTEXTS)('never yields event handlers or stray tags: %s', async (_name, markdown) => {
    const body = domino.createDocument(`<body>${await markdownToHtml(markdown)}</body>`).body;
    const elements = Array.from(body.querySelectorAll('*'));
    expect(elements.length).toBeGreaterThan(0);
    for (const el of elements) {
      expect(Array.from(el.attributes).map((a) => a.name).filter((n) => n.startsWith('on'))).toEqual([]);
      if (el.tagName === 'IMG') expect(el.getAttribute('src')).toMatch(/^y\.png/);
    }
  });

  it('keeps an ordinary image with its description and title', async () => {
    expect((await markdownToHtml('![A & *"b"*](https://a.b/c.png "T & t")')).trim())
      .toBe('<p><img src="https://a.b/c.png" alt="A &amp; &quot;b&quot;" title="T &amp; t"></p>');
  });

  it.each(['//evil.com/x', '/\\\\evil.com/x', '\\\\\\\\evil\\\\x', '</\t/evil.com/x>', '</ /evil.com/x>',
    '/&#47;evil.com/x', '/&sol;evil.com/x', '/&#92;evil.com/x', '/&Tab;/evil.com/x', '&#x2f;&#x2F;evil.com/x', '/&#47evil.com/x'])(
    'removes an address that points at another server without a scheme: %s', async (url) => {
      expect(await markdownToHtml(`[a](${url})`)).toContain('href="#"');
      expect(await markdownToHtml(`![a](${url})`)).toContain('src="#"');
    });

  it('drops attributes when reading underlined text', () => {
    expect(htmlToMarkdown('<p><u style="x" onclick="y">a</u></p>')).toBe('<u>a</u>');
  });
});

describe('findContentLoss', () => {
  it.each([
    ['<img src="http://x/1">', 'image'],
    ['<a data-file-id="f1" href="#">f.pdf</a>', 'attachment'],
    ['<span data-upnote-formula="x^2"></span>', 'formula'],
    ['<table><tr><td colspan="2">x</td></tr></table>', 'merged'],
  ])('reports %s', (html, word) => {
    expect(findContentLoss(html).join(' ')).toMatch(new RegExp(word));
  });

  it('returns nothing for text, lists and plain tables', () => {
    expect(findContentLoss('<p>a</p><table><tr><td colspan="1" rowspan="1">x</td></tr></table>')).toEqual([]);
  });
});

describe('replaceTextInHtml', () => {
  it('replaces across inline formatting and leaves the rest alone', () => {
    const r = replaceTextInHtml('<h2>T</h2><p>one <b>two</b> three</p><img src="x">', 'one two', 'ONE', false);
    expect(r).toEqual({ html: '<h2>T</h2><p>ONE<b></b> three</p><img src="x">', count: 1 });
  });

  it('matches non-breaking spaces and escapes the replacement', () => {
    expect(replaceTextInHtml('<p>a&nbsp;b</p>', 'a b', '<i>&', false).html).toBe('<p>&lt;i&gt;&amp;</p>');
  });

  it('counts every match and changes nothing when several match without replaceAll', () => {
    const html = '<p>x x</p><p>x</p>';
    expect(replaceTextInHtml(html, 'x', 'y', false)).toEqual({ html, count: 3 });
    expect(replaceTextInHtml(html, 'x', 'y', true)).toEqual({ html: '<p>y y</p><p>y</p>', count: 3 });
  });

  it('does not match across paragraphs or inside formulas', () => {
    expect(replaceTextInHtml('<p>a</p><p>b</p>', 'ab', 'z', true).count).toBe(0);
    expect(replaceTextInHtml('<span data-non-editable="true">abc</span>', 'abc', 'z', true).count).toBe(0);
  });

  it('does not re-match its own replacement', () => {
    expect(replaceTextInHtml('<p>a a</p>', 'a', 'aa', true)).toEqual({ html: '<p>aa aa</p>', count: 2 });
  });
});
