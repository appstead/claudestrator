// Atlassian's text formats as the Markdown-ish text a ticket is written in: Jira Cloud's Atlassian Document Format
// (ADF) and Confluence's storage format (XHTML with its own macros). Headings and lists are kept: the acceptance
// criteria are read from them (intake.ts).

/** Atlassian Document Format → Markdown-ish text. Keeps headings and lists, which acceptance-criteria extraction relies on. */
function adfToText(node: unknown): string {
  return blocks(node, 0).replace(/\n{3,}/g, '\n\n').trim();
}

/** A node of Atlassian Document Format. */
interface AdfNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: AdfNode[];
  /** A text node's formatting: `link` (with `attrs.href`), `code`, `strong`, `em`, `strike`… */
  marks?: { type?: string; attrs?: Record<string, unknown> }[];
}

const kids = (n: AdfNode): AdfNode[] => n.content ?? [];

function inline(n: AdfNode): string {
  switch (n.type) {
    case 'text':
      return styled(n);
    case 'hardBreak':
      return '\n';
    case 'mention':
    case 'emoji':
      return String((n.attrs && n.attrs.text) ?? '');
    // A link shown as a card: its address.
    case 'inlineCard':
    case 'blockCard':
    case 'embedCard': {
      const data = n.attrs && n.attrs.data;
      return String((n.attrs && n.attrs.url) ?? (data && typeof data === 'object' && (data as { url?: unknown }).url) ?? '');
    }
    // A file in Jira: the agents cannot open it, but know it is there and what it is called.
    case 'media':
    case 'mediaInline': {
      const a = n.attrs ?? {};
      return attachment(a.alt, a.__fileName, a.url, a.id);
    }
    case 'date':
      return dateOf(n.attrs && n.attrs.timestamp);
    case 'status':
      return `[${String((n.attrs && n.attrs.text) ?? '')}]`;
    default:
      return inlines(kids(n));
  }
}

/** Inline nodes in a row; text under one link becomes one Markdown link, however its words are formatted. */
function inlines(nodes: AdfNode[]): string {
  let out = '';
  for (let i = 0; i < nodes.length; ) {
    const href = linkOf(nodes[i]!);
    let text = '';
    do text += inline(nodes[i++]!);
    while (href !== undefined && i < nodes.length && linkOf(nodes[i]!) === href);
    out += href === undefined ? text : markdownLink(text, href);
  }
  return out;
}

const linkOf = (n: AdfNode): string | undefined => {
  const link = (n.marks ?? []).find((m) => m.type === 'link');
  const href = link && link.attrs && link.attrs.href;
  return typeof href === 'string' ? href : undefined;
};

/** A text node with its marks as Markdown writes them: code in backticks, bold, italics, struck out (a dropped criterion). */
function styled(n: AdfNode): string {
  const text = n.text ?? '';
  const has = (type: string): boolean => (n.marks ?? []).some((m) => m.type === type);
  if (has('code')) return inlineCode(text);
  let out = text;
  if (has('strike')) out = inside(out, (t) => `~~${t}~~`);
  if (has('em')) out = inside(out, (t) => `*${t}*`);
  if (has('strong')) out = inside(out, (t) => `**${t}**`);
  return out;
}

/** `wrap` applied to the text without the spaces around it, which stay outside: `**bold** `, not `**bold **`. */
function inside(text: string, wrap: (core: string) => string): string {
  const core = text.trim();
  if (!core) return text;
  return `${text.slice(0, text.length - text.trimStart().length)}${wrap(core)}${text.slice(text.trimEnd().length)}`;
}

/** A Markdown link to a web or mail address. Any other target (`javascript:`, a relative path) leaves the text alone. */
function markdownLink(text: string, href: string): string {
  const url = href.trim();
  if (!/^(https?|mailto):/i.test(url)) return text;
  // Spaces and brackets would end the link early.
  const target = url.replace(/[\s()<>]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);
  if (!text.trim()) return target;
  return inside(text, (label) => (label === url ? target : `[${label.replace(/[[\]]/g, '\\$&')}](${target})`));
}

/** `[attachment: <name>]`, by the first of `names` there is (a file name, an alt text, an id): a file the agents cannot open, but know of. */
function attachment(...names: unknown[]): string {
  const name = names.find((v): v is string => typeof v === 'string' && v.trim() !== '');
  return `[attachment: ${name ? name.trim() : 'a file'}]`;
}

/** A heading's level as Markdown has them, 1 to 6: Jira's own, or the nearest; 1 for one that is no number. */
function headingLevel(level: unknown): number {
  const n = Number(level ?? 1);
  return Number.isFinite(n) ? Math.min(6, Math.max(1, Math.round(n))) : 1;
}

function blocks(raw: unknown, depth: number): string {
  if (!raw || typeof raw !== 'object') return '';
  const n = raw as AdfNode;
  const indent = '  '.repeat(depth);
  switch (n.type) {
    case 'doc':
    case 'blockquote':
    case 'panel':
    case 'expand':
    case 'tableCell':
    case 'tableHeader':
      return kids(n).map((c) => blocks(c, depth)).join('');
    case 'paragraph':
      return `${inline(n)}\n\n`;
    case 'heading':
      return `${'#'.repeat(headingLevel(n.attrs && n.attrs.level))} ${inline(n)}\n\n`;
    case 'codeBlock':
      return `${fenced(kids(n).map((c) => c.text ?? '').join(''), String((n.attrs && n.attrs.language) ?? ''))}\n\n`;
    case 'rule':
      return '---\n\n';
    // Blocks of their own: a link as a card, an image or a row of files (with the caption under it).
    case 'blockCard':
    case 'embedCard':
      return `${inline(n)}\n\n`;
    case 'mediaSingle':
    case 'mediaGroup':
      return `${kids(n).map(inline).filter(Boolean).join(' ')}\n\n`;
    case 'bulletList':
    case 'orderedList':
      return (
        kids(n)
          .map((item, i) => {
            const marker = n.type === 'orderedList' ? `${i + 1}.` : '-';
            const [first, ...rest] = kids(item);
            const head = first ? blocks(first, depth + 1).trim() : '';
            const tail = rest.map((c) => blocks(c, depth + 1)).join('').trimEnd();
            return `${indent}${marker} ${head}${tail ? `\n${tail.replace(/^(?! )/gm, `${indent}  `)}` : ''}`;
          })
          .join('\n') + '\n\n'
      );
    case 'table':
      return kids(n).map((row) => `| ${kids(row).map((cell) => blocks(cell, 0).trim().replace(/\n+/g, ' ')).join(' | ')} |`).join('\n') + '\n\n';
    // Jira's action items and decisions: a checklist, often the acceptance criteria themselves.
    case 'taskList':
    case 'decisionList':
      return (
        kids(n)
          .map((item) => {
            if (item.type === 'taskList' || item.type === 'decisionList') return blocks(item, depth + 1).trimEnd();
            const state = item.attrs && item.attrs.state;
            const mark = item.type === 'taskItem' ? (state === 'DONE' ? '[x] ' : '[ ] ') : '';
            return `${indent}- ${mark}${inline(item).trim()}`;
          })
          .join('\n') + '\n\n'
      );
    default:
      return n.content ? kids(n).map((c) => blocks(c, depth)).join('') : inline(n);
  }
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  bull: '•',
  middot: '·',
  laquo: '«',
  raquo: '»',
  times: '×',
};

/** Text with its character references (`&lt;`, `&#x1F680;`, `&rsquo;`) decoded; one that names nothing stays as written. */
function decodeEntities(text: string): string {
  return text.replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (m, e: string) => (e[0] === '#' ? codePoint(e[1]!.toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) ?? m : ENTITIES[e] ?? m));
}

/** The text of an XHTML fragment: its line breaks kept, its tags dropped, its entities decoded. */
const plainText = (html: string): string => decodeEntities(html.replace(/<(br|\/p|\/div)\b[^>]*>/g, '\n').replace(/<[^>]+>/g, ''));

/** A fenced code block, with a fence longer than any run of backticks in the code, and its language as one word. */
function fenced(code: string, language = ''): string {
  const fence = '`'.repeat(Math.max(3, longestRun(code) + 1));
  return `${fence}${language.replace(/[^\w+#.-]/g, '')}\n${code.replace(/^\n+/, '').trimEnd()}\n${fence}`;
}

/** Inline code: backticks around it, more of them than it has in a row. */
function inlineCode(code: string): string {
  const ticks = '`'.repeat(longestRun(code) + 1);
  const pad = code.startsWith('`') || code.endsWith('`') ? ' ' : '';
  return `${ticks}${pad}${code}${pad}${ticks}`;
}

const longestRun = (text: string): number => [...text.matchAll(/`+/g)].reduce((n, m) => Math.max(n, m[0].length), 0);

/** A character by its number, or undefined for one Unicode does not have (`&#99999999;` would throw). */
function codePoint(n: number): string | undefined {
  return Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : undefined;
}

/** An ADF date node's timestamp as YYYY-MM-DD; nothing for one that is not a time (it would throw). */
function dateOf(timestamp: unknown): string {
  const d = new Date(Number(timestamp));
  return timestamp && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : '';
}

/** A code macro: its parameters (the language), then its body. */
const CODE_MACRO = /<ac:structured-macro\b[^>]*\bac:name="code"[^>]*>((?:(?!<\/ac:structured-macro>|<ac:plain-text-body>)[\s\S])*)<ac:plain-text-body>([\s\S]*?)<\/ac:plain-text-body>\s*<\/ac:structured-macro>/g;

/** A plain-text body's code: its CDATA sections joined (code with `]]>` in it is split into two), else its decoded text. */
function cdata(body: string): string {
  const sections = [...body.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>/g)];
  return sections.length ? sections.map((m) => m[1]).join('') : plainText(body);
}

/** A code macro's language parameter, as a fence may carry it. */
function codeLanguage(params: string): string {
  const m = params.match(/<ac:parameter\b[^>]*\bac:name="language"[^>]*>([\s\S]*?)<\/ac:parameter>/);
  return m ? plainText(m[1]!) : '';
}

interface AttributeArgs {
  html: string;
  tag: string;
  name: string;
}

/** The decoded value of an attribute of the first `tag` in `html` that has it (`ri:page`'s `ri:content-title`). */
function attribute({ html, tag, name }: AttributeArgs): string | undefined {
  for (const m of html.matchAll(/<([\w:-]+)\b([^>]*)>/g)) {
    if (m[1] !== tag) continue;
    const value = m[2]!.match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`));
    if (value) return decodeEntities(value[1]!);
  }
  return undefined;
}

/** A Confluence link: to a page (`[page: Title]`), to an attachment, to an address, or else (a person, an anchor) its text. */
function confluenceLink(inner: string): string {
  const body = inner.match(/<ac:(?:plain-text-)?link-body>([\s\S]*?)<\/ac:(?:plain-text-)?link-body>/);
  const text = body ? cdata(body[1]!).trim() : '';
  const page = attribute({ html: inner, tag: 'ri:page', name: 'ri:content-title' }) ?? attribute({ html: inner, tag: 'ri:blog-post', name: 'ri:content-title' });
  if (page) return `[page: ${page}]`;
  const file = attribute({ html: inner, tag: 'ri:attachment', name: 'ri:filename' });
  if (file) return attachment(file);
  const url = attribute({ html: inner, tag: 'ri:url', name: 'ri:value' });
  return url ? markdownLink(text, url) : text;
}

/** Marks what `storageToText` set aside: a character of Unicode's private use area, which no page writes. */
const MARK = String.fromCharCode(0xe000);
const KEPT = new RegExp(`${MARK}(\\d+)${MARK}`, 'g');

/**
 * Confluence storage format (XHTML) → Markdown-ish text. Rough by design: structure, not fidelity. Code, links and
 * files are set aside first, as the agents should read them (`List<String>` in a code block is code, not a tag; a link
 * keeps its address), and come back at their place at the end, so neither the tag stripping nor the entity decoding
 * reaches them.
 */
function storageToText(html: string): string {
  const kept: string[] = [];
  const keep = (text: string): string => `${MARK}${kept.push(text) - 1}${MARK}`;
  const block = (text: string): string => `\n\n${keep(text)}\n\n`;
  // What is set aside holds only what was set aside before it (a link around code): a lower number, so this ends.
  const restore = (text: string, below: number): string => text.replace(KEPT, (_, i: string) => (Number(i) < below ? restore(kept[Number(i)]!, Number(i)) : ''));
  // The page's own marks, as characters or as references to one, would bring back what was set aside elsewhere.
  const text = html
    .split(MARK)
    .join('')
    .replace(/&#(?:x0*e000|0*57344);/gi, '')
    .replace(CODE_MACRO, (_, params: string, body: string) => block(fenced(cdata(body), codeLanguage(params))))
    // Links before other CDATA: a link's text is CDATA too.
    .replace(/<ac:link\b[^>]*>([\s\S]*?)<\/ac:link>/g, (_, inner: string) => keep(confluenceLink(inner)))
    .replace(/<ac:image\b([^>]*)>([\s\S]*?)<\/ac:image>/g, (_, attrs: string, inner: string) =>
      keep(attachment(attribute({ html: inner, tag: 'ri:attachment', name: 'ri:filename' }), attribute({ html: inner, tag: 'ri:url', name: 'ri:value' }), attribute({ html: `<ac:image${attrs}>`, tag: 'ac:image', name: 'ac:alt' })))
    )
    // Other plain-text bodies (noformat): their text is all CDATA, which the tag stripping below would drop.
    .replace(/<ac:plain-text-body>([\s\S]*?)<\/ac:plain-text-body>/g, (_, body: string) => block(fenced(cdata(body))))
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, code: string) => block(fenced(code)))
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/g, (_, code: string) => block(fenced(plainText(code))))
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/g, (_, code: string) => keep(inlineCode(plainText(code))))
    .replace(/<a\b([^>]*)>([\s\S]*?)<\/a>/g, (_, attrs: string, inner: string) => {
      const href = attribute({ html: `<a${attrs}>`, tag: 'a', name: 'href' });
      return href === undefined ? inner : keep(markdownLink(plainText(inner), href));
    })
    // A file a macro shows (view-file, a PDF).
    .replace(/<ri:attachment\b[^>]*>/g, (tag: string) => keep(attachment(attribute({ html: tag, tag: 'ri:attachment', name: 'ri:filename' }))))
    .replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/g, (_, _tag: string, inner: string) => (plainText(inner).trim() ? inside(inner, (t) => `**${t}**`) : inner))
    .replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/g, (_, _tag: string, inner: string) => (plainText(inner).trim() ? inside(inner, (t) => `*${t}*`) : inner))
    // Task lists: a checklist item each, without the task's id.
    .replace(/<ac:task-id>[^<]*<\/ac:task-id>/g, '')
    .replace(/<ac:task>\s*<ac:task-status>\s*(complete|incomplete)\s*<\/ac:task-status>/g, (_, st: string) => `\n- ${st === 'complete' ? '[x]' : '[ ]'} `)
    .replace(/<ac:task>/g, '\n- ')
    .replace(/<h([1-6])[^>]*>/g, (_, l) => `\n\n${'#'.repeat(Number(l))} `)
    .replace(/<\/h[1-6]>/g, '\n\n')
    .replace(/<li[^>]*>/g, '\n- ')
    .replace(/<(br|\/p|\/tr|\/ul|\/ol)[^>]*>/g, '\n')
    .replace(/<\/t[dh]>/g, ' | ')
    .replace(/<[^>]+>/g, '');
  const out = decodeEntities(text)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return restore(out, kept.length);
}

export { adfToText, storageToText };
