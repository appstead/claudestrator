// The dashboard's Markdown renderer (page/markdown.ts), which shows plans, tickets, reports and agent replies: text
// anyone could write in Jira or steer an agent into. It runs here as the page runs it, on a `window` of its own.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const page: { renderMarkdown?: (src: string) => string; stripJsonBlock?: (src: string) => string } = {};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'page', 'markdown.js'), 'utf8'), { window: page });
const render = page.renderMarkdown!;

/** Every attribute of every tag the renderer made, as `tag name`. */
const attributes = (html: string): string[] => [...html.matchAll(/<([a-z0-9]+)((?:\s+[^\s=>]+(?:="[^"]*")?)*)\s*>/gi)].flatMap((m) => [...m[2]!.matchAll(/\s+([^\s=>]+)/g)].map((a) => `${m[1]} ${a[1]}`));

test('markdown: text cannot give the links it makes attributes of its own', () => {
  for (const src of [
    '[docs](https://a/(https://evil.example/x/style=position:fixed;inset:0;z-index:9;opacity:0;x:y)',
    'see (https://evil.example/" style="position:fixed)',
    'https://x.example/a_b_c and https://y.example/**z**',
    '[**bold** label](https://x.example/a_b_c) and `code [x](https://y.example)`',
    '\u00000\u0000 [a](https://x.example/`code`)',
  ]) {
    const html = render(src);
    const odd = attributes(html).filter((a) => !['a data-href', 'a tabindex', 'a role', 'div class', 'span class', 'button class', 'button data-action', 'button title'].includes(a));
    assert.deepEqual(odd, [], `${src}\n→ ${html}`);
    assert.doesNotMatch(html, /data-href="[^"]*<(em|strong|a|code)/, `nothing is made inside an address: ${html}`);
    assert.doesNotMatch(html, /\shref=/, `a link carries no href, so nothing but the page's own handler navigates: ${html}`);
  }
  assert.match(render('[**bold** label](https://x.example/p)'), /<a data-href="https:\/\/x\.example\/p" tabindex="0" role="link"><strong>bold<\/strong> label<\/a>/);
  assert.match(render('see https://x.example/a_b_c.'), /<a data-href="https:\/\/x\.example\/a_b_c" tabindex="0" role="link">https:\/\/x\.example\/a_b_c<\/a>\./);
  assert.equal(render('`a` and `<b>`'), '<p><code>a</code> and <code>&lt;b&gt;</code></p>');
});

test('markdown: a long line of spaces, hashes or quote marks renders at once, and nothing throws', () => {
  const quick = (src: string, what: string): string => {
    const started = Date.now();
    const html = render(src);
    assert.ok(Date.now() - started < 300, `${what}: ${Date.now() - started} ms`);
    return html;
  };
  quick(`a | b\n${' '.repeat(100000)}`, 'a table head over a line of spaces');
  quick(`# ${' '.repeat(100000)}x`, 'a heading of spaces');
  quick(`# ${'#'.repeat(100000)}x`, 'a heading of hashes');
  assert.match(quick(`${'>'.repeat(12000)} deep`, 'a quote nested twelve thousand times'), /deep/);
  assert.equal(render('# C# and F# #'), '<h2>C# and F#</h2>', 'closing hashes go, the ones of the text stay');
  assert.equal(render('> > nested'), '<blockquote><blockquote><p>nested</p></blockquote></blockquote>');
  assert.match(render('| a | b |\n|---|:---:|\n| 1 | 2 |'), /<th>a<\/th><th>b<\/th>.*<td>1<\/td><td>2<\/td>/s);
});

test('markdown: a long line or a long report renders in time that grows with its length, not its square', () => {
  const strip = page.stripJsonBlock!;
  for (const [what, text, fn] of [
    ['a line of [ without ]', '['.repeat(40000), render],
    ['blank lines', '\n'.repeat(40000) + 'x', strip],
    ['an open json block', '```json\n' + '\n'.repeat(40000) + 'x', strip],
  ] as const) {
    const started = Date.now();
    fn(text);
    assert.ok(Date.now() - started < 200, `${what}: ${Date.now() - started} ms`);
  }
  // Links whose address never closes, at the size of a long agent reply: each took seconds, growing with its square.
  const size = 440000;
  const fill = (unit: string) => unit.repeat(Math.ceil(size / unit.length));
  for (const [what, text] of [
    ['links that never close', fill('[a](http://')],
    ['links that never close, with a letter', fill('[a](http://x')],
    ['labels of [ before one address', fill(`${'['.repeat(299)}](http://${'x'.repeat(20)}`)],
    ['an address that runs to the end', `[a](http://${'x'.repeat(size)}`],
  ] as const) {
    const started = Date.now();
    render(text);
    assert.ok(Date.now() - started < 200, `${what}: ${Date.now() - started} ms`);
  }
  assert.match(render('[docs](https://a.example/b?c[]=1&d=[::1])'), /<a data-href="https:\/\/a\.example\/b\?c\[\]=1&amp;d=\[::1\]" tabindex="0" role="link">docs<\/a>/, 'an address keeps its brackets');
  assert.equal(strip('## Plan\n\nDo it.\n\n```json\n{"a": 1}\n```\n'), '## Plan\n\nDo it.');
  assert.equal(strip('Text with ```json inline and no block'), 'Text with ```json inline and no block');
  assert.equal(strip('No block at all'), 'No block at all');
});

test('markdown: a picture is drawn only as cs-img:N of the pictures given, and only a data: URI of an image', () => {
  const md = page.renderMarkdown as unknown as (src: string, images?: readonly string[]) => string;
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  assert.match(md('![the banner](cs-img:0)', [png]), new RegExp(`<img class="md-img" src="${png.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}" alt="the banner" loading="lazy">`));
  assert.doesNotMatch(md('![x](cs-img:1)', [png]), /<img/, 'none of that number');
  for (const bad of ['javascript:alert(1)', 'https://evil.test/x.png', 'data:text/html;base64,PHNjcmlwdD4=', 'data:image/png;base64,AA" onerror="alert(1)']) {
    assert.doesNotMatch(md('![x](cs-img:0)', [bad]), /<img/, bad);
  }
  assert.doesNotMatch(md('![x](https://evil.test/x.png)'), /<img/, 'no picture from an address');
  assert.doesNotMatch(md('![x](cs-img:0)'), /<img/, 'no pictures given: none drawn');
  assert.match(md('![a "quoted" <alt>](cs-img:0)', [png]), /alt="a &quot;quoted&quot; &lt;alt&gt;"/);
  assert.doesNotMatch(render('![x](cs-img:0)'), /<img/, 'the pictures of one render are not the next one\'s');
});
