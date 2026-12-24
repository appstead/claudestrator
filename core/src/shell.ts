// The shell, as far as the guard reads it: words (quotes, escapes, braces, `$'…'`), simple commands (`;`, `&&`, `|`,
// subshells, substitutions, heredocs), the redirections of one, and what runs before its command (`VAR=x`, keywords,
// `timeout 60`, `xargs`). No policy and no file system: text in, text out, so it runs under a fuzzer and in every host.
import * as os from 'os';
import * as path from 'path';
import { CASELESS } from './guard-paths';

/** A simple command of a command line, and whether it runs only once the command before it succeeded, in its shell (`a && b`). */
interface Segment {
  text: string;
  and: boolean;
  /** Whether its output is piped into the next simple command (`a | b`: a). */
  piped: boolean;
}

/** A character of a word, and whether a quote or a backslash made it literal (no brace expansion, no pattern). */
interface Ch {
  c: string;
  q: boolean;
}

/** The most words one brace list may become: past it the word is one whose value is not known (see `expandBraces`). */
const MAX_EXPANSION = 1000;

const ANSI_ESCAPES: Record<string, string> = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };

/** The text of `$'…'` from `i` (just past the opening quote) to its closing quote: `[text, index after it]`. */
function ansiC(line: string, i: number): [string, number] {
  let out = '';
  while (i < line.length && line[i] !== "'") {
    if (line[i] !== '\\') {
      out += line[i++];
      continue;
    }
    const e = line[i + 1] ?? '';
    const hex = e === 'x' ? line.slice(i + 2).match(/^[0-9a-fA-F]{1,2}/) : e === 'u' ? line.slice(i + 2).match(/^[0-9a-fA-F]{1,4}/) : e === 'U' ? line.slice(i + 2).match(/^[0-9a-fA-F]{1,8}/) : null;
    const oct = line.slice(i + 1).match(/^[0-7]{1,3}/);
    if (hex) {
      out += String.fromCodePoint(parseInt(hex[0], 16));
      i += 2 + hex[0].length;
    } else if (oct) {
      out += String.fromCharCode(parseInt(oct[0], 8));
      i += 1 + oct[0].length;
    } else {
      out += ANSI_ESCAPES[e] ?? e;
      i += 2;
    }
  }
  if (i >= line.length) throw new Error("unclosed $' quote");
  return [out, i + 1];
}

/** The most calls the expansion of one word may take: nested lists multiply, and the limit on words is only checked as they come out. */
const MAX_WORK = 20 * MAX_EXPANSION;

/**
 * What a word whose brace list is too long to expand becomes. The shell expands it all (`{,}` twelve times then
 * `{x,/home/u}` is 8192 words, half of them /home/u), so the word as written says nothing of what it names: it is
 * given as a variable, whose value the guard does not know: it refuses a command with one, wherever it stands.
 */
const TOO_MANY_BRACES = '$TOO_MANY_BRACE_EXPANSIONS';
const UNKNOWN_WORD: Ch[] = [...TOO_MANY_BRACES].map((c) => ({ c, q: false }));

/** `{a,b}` and `{1..3}` as the shell expands them, outside quotes; anything else stays as written. */
function expandBraces(w: Ch[]): Ch[][] {
  try {
    return expandWithin(w, { left: MAX_WORK });
  } catch (error) {
    if (error === OUT_OF_WORK) return [UNKNOWN_WORD];
    throw error;
  }
}

const OUT_OF_WORK = new Error('too many brace expansions');

function expandWithin(w: Ch[], budget: { left: number }): Ch[][] {
  if (--budget.left < 0) throw OUT_OF_WORK;
  for (let i = 0; i < w.length; i++) {
    if (w[i]!.q || w[i]!.c !== '{') continue;
    let depth = 0;
    let close = -1;
    const commas: number[] = [];
    for (let j = i; j < w.length; j++) {
      const x = w[j]!;
      if (x.q) continue;
      if (x.c === '{') depth++;
      else if (x.c === '}' && --depth === 0) {
        close = j;
        break;
      } else if (x.c === ',' && depth === 1) commas.push(j);
    }
    if (close === -1) return [w];
    const pre = w.slice(0, i);
    const post = w.slice(close + 1);
    let alts: Ch[][] | null = null;
    if (commas.length) {
      const bounds = [i, ...commas, close];
      alts = bounds.slice(0, -1).map((b, k) => w.slice(b + 1, bounds[k + 1]));
    } else {
      const range = w.slice(i + 1, close).map((x) => x.c).join('').match(/^(-?\d+|[A-Za-z])\.\.(-?\d+|[A-Za-z])$/);
      if (range) {
        const num = /\d/.test(range[1]!);
        const [a, b] = num ? [Number(range[1]), Number(range[2])] : [range[1]!.charCodeAt(0), range[2]!.charCodeAt(0)];
        if (Math.abs(b - a) < MAX_EXPANSION) {
          const step = a <= b ? 1 : -1;
          alts = [];
          for (let n = a; step > 0 ? n <= b : n >= b; n += step) alts.push([...(num ? String(n) : String.fromCharCode(n))].map((c) => ({ c, q: false })));
        }
      }
    }
    if (!alts) continue; // `{}`, `{x}`: as written
    // Stop at the first alternative that takes it past the limit: `{a,b}` forty times would be 2^40 words to count.
    const out: Ch[][] = [];
    for (const alt of alts) {
      out.push(...expandWithin([...pre, ...alt, ...post], budget));
      if (out.length > MAX_EXPANSION) throw OUT_OF_WORK;
    }
    return out;
  }
  return [w];
}

/**
 * Splits a simple command into the words the shell would run: whitespace separates; quotes ('…', "…", $'…') group and
 * go; a backslash makes the next character literal (`\git` is git, `g\it` too); a brace list becomes a word per item
 * (`{git,clean,-fdx}` is three). A variable's value or what a pattern matches is not known here and stays as written.
 */
function tokenize(line: string): string[] {
  const words: Ch[][] = [];
  let cur: Ch[] = [];
  let has = false;
  const push = (c: string, q: boolean): void => {
    for (const ch of c) cur.push({ c: ch, q });
    has = true;
  };
  for (let i = 0; i < line.length; ) {
    const ch = line[i]!;
    if (ch === "'") {
      const end = line.indexOf("'", i + 1);
      if (end === -1) throw new Error("unclosed ' quote");
      push(line.slice(i + 1, end), true);
      i = end + 1;
    } else if (ch === '$' && line[i + 1] === "'") {
      const [text, next] = ansiC(line, i + 2);
      push(text, true);
      i = next;
    } else if (ch === '"') {
      let j = i + 1;
      let text = '';
      for (; j < line.length && line[j] !== '"'; j++) {
        if (line[j] === '\\' && '$`"\\\n'.includes(line[j + 1] ?? '')) text += line[++j];
        else text += line[j];
      }
      if (j >= line.length) throw new Error('unclosed " quote');
      push(text, true);
      i = j + 1;
    } else if (ch === '\\') {
      push(line[i + 1] ?? '', true);
      i += 2;
    } else if (/\s/.test(ch)) {
      if (has) words.push(cur);
      cur = [];
      has = false;
      i++;
    } else {
      push(ch, false);
      i++;
    }
  }
  if (has) words.push(cur);
  return words.flatMap((w) => expandBraces(w)).map((w) => w.map((x) => x.c).join(''));
}

/** The words of a simple command, as the shell splits them (or at whitespace if they do not parse). */
function wordsOf(text: string): string[] {
  try {
    return tokenize(text);
  } catch {
    return text.trim().split(/\s+/);
  }
}

/** Just past what starts at `i` and is one piece of a word: a quoted text, an escaped character, a `${…}`, or one character. */
function pieceEnd(text: string, i: number): number {
  const ch = text[i]!;
  if (ch === '\\') return i + 2;
  if (ch === "'") {
    const end = text.indexOf("'", i + 1);
    return end === -1 ? text.length : end + 1;
  }
  const ansi = ch === '$' && text[i + 1] === "'";
  if (ch === '"' || ansi) {
    const close = ansi ? "'" : '"';
    let j = i + (ansi ? 2 : 1);
    while (j < text.length && text[j] !== close) j += text[j] === '\\' ? 2 : 1;
    return j + 1;
  }
  if (ch === '$' && text[i + 1] === '{') {
    let j = i + 2;
    while (j < text.length && text[j] !== '}') j = pieceEnd(text, j);
    return j + 1;
  }
  return i + 1;
}

/** A redirection's operator, as bash and zsh write it (`>|` and `>!` write over a file whatever `noclobber` says). */
const REDIRECTION = /&>>?[|!]?|<<<|<<-?|<>|<&|<|>>?&[|!]?|>>?[|!]?/y;

/** A simple command's words and redirections, each as written: quotes and escapes still in it. */
interface RawParts {
  words: string[];
  redirections: { operator: string; target: string }[];
}

/**
 * Splits a simple command into words and redirections before any quote goes, so a quoted `'>'` is a word and an operator
 * needs no space around it (`git</dev/null push`). A number or a `{name}` right before an operator is its descriptor.
 */
function rawParts(text: string): RawParts {
  const words: string[] = [];
  const redirections: RawParts['redirections'] = [];
  let i = 0;
  const word = (): string => {
    const from = i;
    while (i < text.length && !/[\s<>]/.test(text[i]!) && !(text[i] === '&' && text[i + 1] === '>')) i = pieceEnd(text, i);
    return text.slice(from, i);
  };
  const blanks = (): void => {
    while (i < text.length && /\s/.test(text[i]!)) i++;
  };
  for (blanks(); i < text.length; blanks()) {
    const w = word();
    REDIRECTION.lastIndex = i;
    const operator = REDIRECTION.exec(text)?.[0];
    if (w && !(operator && !operator.startsWith('&') && /^(\d+|\{[A-Za-z_]\w*\})$/.test(w))) words.push(w);
    if (!operator) continue;
    i += operator.length;
    blanks();
    redirections.push({ operator, target: word() });
  }
  return { words, redirections };
}

/** A simple command as the shell runs it: its words, the files its redirections write, and what it reads. */
interface Parsed {
  /** Its words without the redirections, which are not arguments: `git branch -a 2>/dev/null` lists branches. */
  words: string[];
  /** The files it redirects output to (`> f`, `2>> f`, `&> f`, `>& f`, `<> f`); `/dev/null` and `>&2` are not files. */
  redirects: string[];
  /** The text a here-string feeds it (`bash <<< 'cmd'`), if any. */
  herestring: string | null;
  /** Whether a redirection feeds its input (`< f`, a here-document, a here-string) instead of the pipe before it. */
  fedByRedirect: boolean;
}

function parseSimple(text: string): Parsed {
  const { words, redirections } = rawParts(text);
  const redirects: string[] = [];
  let herestring: string | null = null;
  for (const { operator, target } of redirections) {
    // `>! f` writes f in zsh; in bash it writes `!`, and f is an argument.
    if (operator.endsWith('!')) words.push(target);
    if (operator === '<<<') herestring = wordsOf(target).join(' ');
    if (!operator.includes('>')) continue;
    for (const file of wordsOf(target)) {
      if (operator.includes('>&') && /^(\d+-?|-)$/.test(file)) continue;
      if (file && !/^\/dev\/(null|stdout|stderr|tty)$/.test(file)) redirects.push(file);
    }
  }
  return { words: wordsOf(words.join(' ')), redirects, herestring, fedByRedirect: redirections.some(({ operator }) => operator.startsWith('<')) };
}

interface ParseOptionsArgs {
  args: string[];
  short: string;
  long: string[];
}

/**
 * Options parsed as a command does: `-o F`, `-oF`, `-sSLo F` (a cluster ends at its first option that takes a value),
 * `--output F`, `--output=F`. `short` holds the letters of the options that take a value, `long` the long ones.
 */
function parseOptions({ args, short, long }: ParseOptionsArgs): { values: (...names: string[]) => string[]; flags: Set<string>; plain: string[] } {
  const found: [string, string][] = [];
  const flags = new Set<string>();
  const plain: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') {
      plain.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) found.push([a.slice(0, eq), a.slice(eq + 1)]);
      else if (long.includes(a)) found.push([a, args[++i] ?? '']);
      else flags.add(a);
    } else if (a.startsWith('-') && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const c = a[j]!;
        if (!short.includes(c)) {
          flags.add(`-${c}`);
          continue;
        }
        found.push([`-${c}`, a.slice(j + 1) || (args[++i] ?? '')]);
        break;
      }
    } else plain.push(a);
  }
  return { values: (...names) => found.filter(([n]) => names.includes(n)).map(([, v]) => v), flags, plain };
}

/** The plain words of a command line, past its options and the values they take. */
function plainWords(args: string[], valued: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') return [...out, ...args.slice(i + 1)];
    if (!a.startsWith('-')) out.push(a);
    else if (valued.includes(a)) i++;
  }
  return out;
}

/**
 * What stands for a command line the guard cannot follow: a quote it finds no end of, or a here-document whose start or
 * end shells read differently. Text it took for data could be commands there, so a command with this word is refused.
 */
const UNREADABLE = '$UNREADABLE_COMMAND_LINE';

/** A here-document whose body starts at the next line. */
interface Heredoc {
  delimiter: string;
  /** Whether its delimiter is quoted: its body is text as it stands. */
  quoted: boolean;
  /** `<<-`: tabs before its lines, the last one too, do not count. */
  tabs: boolean;
}

/** The here-document whose `<<` is at `i`, and the index past its delimiter; null when there is none the guard can read. */
function heredocAt(text: string, i: number): { heredoc: Heredoc; end: number } | null {
  const tabs = text[i + 2] === '-';
  let from = i + (tabs ? 3 : 2);
  while (text[from] === ' ' || text[from] === '\t') from++;
  let end = from;
  while (end < text.length && !/[ \t\n;&|<>()]/.test(text[end]!)) end = pieceEnd(text, end);
  const word = text.slice(from, end);
  // A substitution or `$'…'` in it: shells differ on what the delimiter is.
  if (!word || end > text.length || /`|\$['"({]/.test(word)) return null;
  const quoted = /['"\\]/.test(word);
  let delimiter = '';
  for (let j = 0; j < word.length; ) {
    const next = pieceEnd(word, j);
    const piece = word.slice(j, next);
    delimiter += /^['"]/.test(piece) ? piece.slice(1, -1) : piece.replace(/^\\/, '');
    j = next;
  }
  return /[\n\\]/.test(delimiter) ? null : { heredoc: { delimiter, quoted, tabs }, end };
}

interface HeredocBodyArgs {
  text: string;
  /** Where its first line starts. */
  from: number;
  heredoc: Heredoc;
  /** What closes the substitution or subshell it is in, if any. */
  close: string | null;
}

/**
 * The body of a here-document, and the index past the line that ends it: the text's end when none does. With an
 * unquoted delimiter a `\` at the end of a line joins the next one to it before it is compared. `clear` is false when
 * shells differ on where it ends: inside a substitution some end it at `EOF)` too, or at the substitution's end.
 */
function heredocBody({ text, from, heredoc, close }: HeredocBodyArgs): { body: string; end: number; clear: boolean } {
  let clear = true;
  let line = '';
  let start = from;
  for (let i = from; i < text.length; ) {
    const eol = text.indexOf('\n', i);
    const part = text.slice(i, eol === -1 ? text.length : eol);
    line += part;
    const joined = !heredoc.quoted && eol !== -1 && (part.length - part.replace(/\\+$/, '').length) % 2 === 1;
    if (joined) {
      line = line.slice(0, -1);
      i = eol + 1;
      continue;
    }
    const compared = heredoc.tabs ? line.replace(/^\t+/, '') : line;
    if (compared === heredoc.delimiter) return { body: text.slice(from, start), end: eol === -1 ? text.length : eol + 1, clear };
    if (close !== null && compared.startsWith(`${heredoc.delimiter}${close}`)) clear = false;
    if (eol === -1) break;
    line = '';
    start = i = eol + 1;
  }
  return { body: text.slice(from), end: text.length, clear: close === null };
}

/** Where the reading of a `case` is: at a pattern (after `in` and `;;`), or at a branch's commands. */
type CasePart = 'pattern' | 'commands';

/** What is around a substitution, a subshell or a `${…}` while it is read. */
interface Frame {
  outer: string;
  quote: string | null;
  close: string;
  leaves: string | null;
  and: boolean;
  heredocs: Heredoc[];
  cases: CasePart[];
  arithmetic: number;
  shifts: boolean;
}

/** How much of a `case WORD in` a command so far is, past the keywords before it (`then case $1 in`). */
function caseHead(current: string): 'word' | 'in' | null {
  // Longer than any `case` line: it would be read again at each space of it.
  if (!/\bcase\b/.test(current.slice(0, 100)) || current.length > 1_000) return null;
  const { words } = rawParts(current);
  const [first, , third, ...more] = words.slice(words.findIndex((w) => !KEYWORDS.has(w)));
  if (first !== 'case' || more.length) return null;
  return third === 'in' ? 'in' : words.at(-1) !== 'case' && third === undefined ? 'word' : null;
}

/** Whether a command so far is inside a subscript or the old arithmetic (`a[1`, `$[1`), where `<<` shifts and `#` is no comment. */
function inSubscript(current: string): boolean {
  let depth = 0;
  for (let i = 0; i < current.length; i = pieceEnd(current, i)) {
    if (current[i] === '[' && (depth || /[\w$]/.test(current[i - 1] ?? ''))) depth++;
    else if (current[i] === ']' && depth) depth--;
  }
  return depth > 0;
}

/** Whether a text closes a parenthesis it did not open: in a here-document inside `$(…)`, bash 3.2 (macOS's) ends the substitution there. */
function closesParen(text: string): boolean {
  let open = 0;
  for (const [paren] of text.matchAll(/[()]/g)) {
    open += paren === '(' ? 1 : -1;
    if (open < 0) return true;
  }
  return false;
}

/** More here-documents on a line, or one in a substitution of another's text more times over, than anybody writes. */
const MAX_HEREDOCS = 20;

/**
 * Splits on `;`, `&&`, `||`, `|`, `&` and newlines outside quotes; drops comments, the patterns of a `case` and the text
 * of here-documents (what a substitution in one runs is a command: only a quoted delimiter makes it text). A command
 * after `&&` is marked as one that runs only if the command before it succeeded, unless a subshell came between.
 */
function simpleCommands(command: string): Segment[] {
  return split(command)
    .map((s) => ({ ...s, text: s.text.trim() }))
    .filter((s) => s.text);
}

/** `depth` counts the here-documents the text is the body of: in one, only substitutions are commands and quotes are text. */
function split(text: string, depth = 0): Segment[] {
  // `$(…)` and `` `…` `` run as commands of their own, inside double quotes too; in the command around them they leave
  // `$SUBST`, a value nobody can check (so `rm -r $(pwd)/..` is refused). A process substitution (`<(…)`, `>(…)`)
  // leaves the path the shell gives it, `/dev/fd/63`. A plain `( … )` subshell leaves nothing, and an empty one `()`,
  // which is a function's definition (`f() { …; }`).
  const SUBST = '$SUBST';
  const PIPE = '/dev/fd/63';
  const BODY = 'here-document';
  const segments: Segment[] = [];
  const stack: Frame[] = [];
  let current = '';
  let quote: string | null = depth ? BODY : null;
  // Whether current runs only once the command before it succeeded; whether a subshell ran inside it, so that what
  // follows its `&&` follows the subshell, not the last command in it (`(cd x && y) && z` runs z here).
  let and = false;
  let nested = false;
  // The here-documents the current line starts, and the `case`s open around it, the innermost last.
  let heredocs: Heredoc[] = [];
  let cases: CasePart[] = [];
  // How many parentheses deep in `$((…))` or `((…))`, where `<<` shifts, and whether one did.
  let arithmetic = 0;
  let shifts = false;
  // Up to where current is quoted or escaped (`\ `, `\>`): what is there is no blank and no operator.
  let escaped = 0;
  const last = (): string => (current.length > escaped ? current[current.length - 1]! : '');
  const unreadable = (): void => void segments.push({ text: UNREADABLE, and: false, piped: false });
  const open = (close: string, leaves: string | null): void => {
    stack.push({ outer: current, quote, close, leaves, and, heredocs, cases, arithmetic, shifts });
    current = '';
    escaped = 0;
    quote = null;
    and = false;
    cases = [];
    // A subshell is on the same line as what is around it; a substitution is read on its own.
    if (leaves === null) return;
    heredocs = [];
    arithmetic = 0;
    shifts = false;
  };
  const substitution = (i: number): number => {
    open(')', SUBST);
    if (text[i + 2] === '(') arithmetic = 1;
    return i + 1;
  };
  /** Ends a command; one that is the `esac` of a `case` ends that too. */
  const end = (piped = false): void => {
    segments.push({ text: current, and, piped });
    const part = cases[cases.length - 1];
    if (/^\s*esac(?![^\s<>])/.test(current)) cases.pop();
    else if (part === 'pattern' && current.trim()) {
      unreadable(); // a pattern with no `)` after it
      cases[cases.length - 1] = 'commands';
    }
    current = '';
    escaped = 0;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const top = stack[stack.length - 1];
    const inPattern = quote === null && cases[cases.length - 1] === 'pattern';
    const pattern = inPattern && Boolean(current.trim()) && !/^\s*esac\s*$/.test(current);
    if (pattern && ch === ')') {
      cases[cases.length - 1] = 'commands';
      current = '';
      escaped = 0;
      continue;
    }
    if (top && quote === null && ch === top.close) {
      const inside = current;
      if (top.close === '}') current = `${top.outer}\${${inside}}`;
      else {
        segments.push({ text: inside, and, piped: false });
        current = top.outer + (top.leaves ?? (inside.trim() ? '' : '()'));
        nested = true;
        // A here-document that would start after its substitution, or no arithmetic after all (`$((cat <<X) )`).
        if ((top.leaves !== null && heredocs.length) || (arithmetic === 2 && shifts && text[i + 1] !== ')')) unreadable();
      }
      stack.pop();
      escaped = current.length;
      if (arithmetic < 2) shifts = top.shifts;
      ({ quote, and, heredocs, cases, arithmetic } = top);
      continue;
    }
    // In backquotes `\``  and `\$(` lose the backslash first, and run a command within the command.
    if (top && top.close === '`' && ch === '\\' && (text[i + 1] === '`' || text.startsWith('$(', i + 1))) unreadable();
    // A `\` at the end of a line continues it, in a word too: `r\⏎m` is rm.
    if (ch === '\\' && text[i + 1] === '\n' && quote !== "'" && quote !== "$'") {
      i++;
      continue;
    }
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      escaped = current.length;
      continue;
    }
    // $'…' takes backslash escapes, so `$'\''` does not end it.
    if (quote === "$'") {
      if (ch === '\\') current += ch + (text[++i] ?? '');
      else {
        current += ch;
        if (ch === "'") quote = null;
      }
      escaped = current.length;
      continue;
    }
    // `${ cmd; }` and `${| cmd; }` run cmd in newer shells.
    if (ch === '$' && /^\{[\s|]/.test(text.slice(i + 1, i + 3))) unreadable();
    if (quote === '"' || quote === BODY) {
      if (ch === '\\') current += ch + (text[++i] ?? '');
      else if (ch === '`') open('`', SUBST);
      else if (ch === '$' && text[i + 1] === '(') i = substitution(i);
      else {
        current += ch;
        if (ch === quote) quote = null;
        escaped = current.length;
      }
      continue;
    }
    if (ch === '$' && text[i + 1] === "'") {
      quote = "$'";
      current += "$'";
      i++;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
    } else if (ch === '\\') {
      current += ch + (text[++i] ?? '');
      escaped = current.length;
    } else if (ch === '`') {
      open('`', SUBST);
    } else if (ch === '$' && text[i + 1] === '(') {
      i = substitution(i);
    } else if (ch === '$' && text[i + 1] === '{') {
      i++;
      open('}', '');
    } else if (top && top.close === '}') {
      current += ch; // no operator, comment or here-document in a `${x:-…}`
    } else if (ch === '#' && (current === '' || /[ \t\n]/.test(last())) && (arithmetic || inSubscript(current))) {
      unreadable(); // a comment only if this is no arithmetic after all
      current += ch;
    } else if (ch === '#' && (current === '' || /[ \t\n]/.test(last()))) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++;
    } else if (inPattern && !current.trim() && /[ \t\n(]/.test(ch)) {
      if (ch === '\n') i = bodies(i);
    } else if (pattern && ch === '|') {
      current += ch;
    } else if (ch === '<' && text[i + 1] === '<' && text[i + 2] === '<') {
      current += '<<<';
      i += 2;
    } else if (ch === '<' && text[i + 1] === '<') {
      const read = arithmetic ? null : heredocAt(text, i);
      if (arithmetic) {
        shifts = true;
        if (stack[stack.length - arithmetic]?.leaves === null) unreadable(); // dash has no `((…))`: a here-document there
      } else if (!read || heredocs.length >= MAX_HEREDOCS || inSubscript(current)) unreadable();
      if (read) heredocs.push(read.heredoc);
      const past = read ? read.end : i + 2;
      current += text.slice(i, past);
      i = past - 1;
    } else if (ch === '(' && /[<>]/.test(last())) {
      current = current.slice(0, -1);
      open(')', PIPE);
    } else if (ch === '(') {
      open(')', null);
      if (arithmetic || text[i + 1] === '(') arithmetic++;
    } else if ((ch === '&' && (text[i + 1] === '>' || last() === '>' || last() === '<')) || (ch === '|' && (last() === '>' || current.endsWith('>&')))) {
      // Part of a redirection, not a separator: `&> f`, `>& f`, `<&3`, `>| f`, zsh's `>&| f`.
      current += ch;
    } else if (/[ \t\n]/.test(ch) && caseHead(current) === 'in') {
      end();
      and = nested = false;
      cases.push('pattern');
      if (ch === '\n') i = bodies(i);
    } else if (ch === '\n' && caseHead(current) === 'word') {
      current += ch; // its `in` may be on a line of its own
      i = bodies(i);
    } else if (ch === ';' || ch === '\n' || ch === '|' || ch === '&' || ch === ')') {
      const twice = (ch === '|' || ch === '&') && text[i + 1] === ch;
      end(ch === '|' && !twice);
      and = ch === '&' && twice && !nested;
      nested = false;
      if (twice) i++;
      else if (ch === '|' && text[i + 1] === '&') i++; // |& pipes stderr too
      else if (ch === ';' && (text[i + 1] === ';' || text[i + 1] === '&')) {
        // `;;`, `;&` and `;;&` end a branch of a `case`: a pattern follows.
        i += text[i + 1] === ';' && text[i + 2] === '&' ? 2 : 1;
        if (cases.length) cases[cases.length - 1] = 'pattern';
      } else if (ch === '\n') i = bodies(i);
    } else current += ch;
  }
  if (stack.length || (quote !== null && quote !== BODY)) unreadable();
  if (!depth || stack.length) end();
  // Unclosed substitutions: what was around them is still a command.
  while (stack.length) segments.push({ text: stack.pop()!.outer, and: false, piped: false });
  return segments;

  /** Past the here-documents of the line that ends at `i`: the index of the last character of their text. */
  function bodies(i: number): number {
    let from = i + 1;
    for (const h of heredocs.splice(0)) {
      const { body, end: past, clear } = heredocBody({ text, from, heredoc: h, close: stack[stack.length - 1]?.close ?? null });
      if (!clear || depth >= MAX_HEREDOCS || (closesParen(body) && stack.some((f) => f.leaves === SUBST))) unreadable();
      else if (!h.quoted) segments.push(...split(body, depth + 1));
      from = past;
    }
    return from - 1;
  }
}

/** Words that come before the command itself: shell keywords (`coproc` runs it in the background). */
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', '!', '{', '}', 'coproc']);

/**
 * Commands that run the command in their arguments, and the options of theirs that take a value. `positional` is how
 * many plain arguments come before the command (`timeout DURATION cmd`); `shell`, the options whose value is a
 * command line a shell runs (`script -c 'git push'`); `split`, those whose value is split into the command and its
 * arguments (`env -S 'git push'`); `flags`, the long options that take no value. A long option of none of these
 * lists, spelled without `=VALUE` and followed by more words, hides whether those words are its value or the command.
 */
interface Wrapper {
  valued: string[];
  positional?: number;
  shell?: string[];
  split?: string[];
  flags?: string[];
  applet?: true;
}

const WRAPPERS: Record<string, Wrapper> = {
  sudo: {
    valued: ['-u', '-g', '-h', '-p', '-C', '-D', '-r', '-t', '-U', '-T', '--user', '--group', '--host', '--prompt', '--close-from', '--chdir', '--role', '--type', '--other-user', '--chroot', '--command-timeout'],
    flags: ['--preserve-env', '--login', '--non-interactive', '--stdin', '--shell', '--set-home', '--background', '--askpass', '--bell', '--preserve-groups', '--reset-timestamp', '--remove-timestamp', '--validate', '--list'],
  },
  command: { valued: [] },
  builtin: { valued: [] },
  exec: { valued: ['-a'] },
  env: { valued: ['-u', '-C', '--unset', '--chdir'], split: ['-S', '--split-string'], flags: ['--ignore-environment', '--null', '--debug', '--default-signal', '--ignore-signal', '--block-signal', '--list-signal-handling'] },
  nohup: { valued: [] },
  nice: { valued: ['-n', '--adjustment'] },
  ionice: { valued: ['-c', '-n', '-p', '-P', '-u', '--class', '--classdata', '--pid', '--pgid', '--uid'], flags: ['--ignore'] },
  timeout: { valued: ['-s', '-k', '--signal', '--kill-after'], positional: 1, flags: ['--preserve-status', '--foreground', '--verbose'] },
  // They run their first argument as a command of their own (`busybox rm -f x`); what comes first is the command,
  // an option of theirs too (`busybox --install`).
  busybox: { valued: [], applet: true },
  toybox: { valued: [], applet: true },
  stdbuf: { valued: ['-i', '-o', '-e', '--input', '--output', '--error'] },
  // `-i`, `-e` and `-l` take their value attached, if any.
  xargs: {
    valued: ['-I', '-n', '-P', '-L', '-d', '-E', '-s', '-a', '--max-args', '--max-procs', '--delimiter', '--arg-file', '--max-lines', '--max-chars', '--eof', '--process-slot-var'],
    flags: ['--null', '--no-run-if-empty', '--verbose', '--interactive', '--open-tty', '--exit', '--show-limits', '--replace'],
  },
  parallel: {
    valued: ['-j', '--jobs', '-S', '--sshlogin', '--sshloginfile', '--slf', '-a', '--arg-file', '--colsep', '-C', '-d', '--delimiter', '-E', '-I', '--joblog', '--results', '--res', '--tmpdir', '-n', '--max-args', '-N', '-L', '--max-lines', '--delay', '--timeout', '--memfree', '--load', '--tagstring', '--workdir', '--wd', '--basefile', '--bf', '--return', '--transferfile', '--tf', '--env', '--profile', '-J', '--halt', '--retries'],
    flags: ['--keep-order', '--tag', '--line-buffer', '--lb', '--group', '--ungroup', '--dry-run', '--bar', '--progress', '--eta', '--verbose', '--null', '--no-notice', '--will-cite', '--xargs', '--quote', '--pipe', '--pipepart', '--round-robin', '--shuf', '--plain', '--nonall', '--onall', '--trim', '--no-run-if-empty', '--silent'],
  },
  caffeinate: { valued: ['-t', '-w'] },
  chrt: { valued: [], positional: 1 },
  taskset: { valued: [], positional: 1 },
  doas: { valued: ['-u', '-C'] },
  time: { valued: ['-f', '-o', '--format', '--output'], flags: ['--append', '--portability', '--verbose', '--quiet'] },
  watch: { valued: ['-n', '--interval', '-q', '--equexit'], flags: ['--differences', '--exec', '--no-title', '--beep', '--errexit', '--chgexit', '--color', '--no-color', '--no-wrap', '--precise', '--no-linewrap'] },
  npx: { valued: ['-p', '--package', '-w', '--workspace', '--prefix', '--registry', '--cache', '--userconfig', '--loglevel'], shell: ['-c', '--call'], flags: ['--yes', '--no', '--quiet', '--silent', '--no-install', '--ignore-existing', '--prefer-offline', '--prefer-online', '--offline', '--workspaces', '--include-workspace-root'] },
  pnpx: { valued: [] },
  bunx: { valued: ['-p', '--package'], flags: ['--bun', '--silent', '--verbose', '--no-install'] },
  uvx: { valued: ['--from', '--with', '--python', '-p', '--index', '--index-url', '--extra-index-url', '--env-file', '--directory', '--with-requirements'], flags: ['--isolated', '--offline', '--refresh', '--no-cache', '--quiet', '--verbose', '--native-tls', '--no-config', '--no-progress', '--preview'] },
  corepack: { valued: [] },
  flock: { valued: ['-w', '--wait', '--timeout', '-E', '--conflict-exit-code'], positional: 1, shell: ['-c', '--command'], flags: ['--shared', '--exclusive', '--unlock', '--nonblock', '--nb', '--close', '--no-fork', '--verbose'] },
  script: { valued: ['-t', '-T', '-I', '-O', '-B', '-E', '-m', '--timing', '--log-io', '--log-in', '--log-out', '--log-timing', '--echo', '--logging-format'], positional: 1, shell: ['-c', '--command'], flags: ['--append', '--flush', '--force', '--quiet', '--return'] },
  setsid: { valued: [], flags: ['--ctty', '--fork', '--wait'] },
  'ssh-agent': { valued: ['-a', '-E', '-t', '-P', '-O'] },
  strace: { valued: ['-e', '-o', '-p', '-s', '-u', '-E', '-a', '-b', '-I', '-O', '-P', '-S', '-X'] },
  ltrace: { valued: ['-e', '-o', '-p', '-s', '-u', '-a', '-A', '-D', '-l', '-n', '-F', '-x', '-w'] },
  fakeroot: { valued: ['-l', '--lib', '--faked', '-s', '-i', '-b'] },
  unbuffer: { valued: [] },
  chronic: { valued: [] },
  'sandbox-exec': { valued: ['-f', '-n', '-p', '-D'] },
  screen: { valued: ['-S', '-c', '-e', '-h', '-p', '-s', '-T', '-t', '-X', '-Logfile'] },
  // macOS: `arch -arm64 cmd` runs cmd for an architecture, `xcrun cmd` a developer tool (git among them).
  arch: { valued: ['-arch', '-e', '-d'] },
  xcrun: { valued: ['-sdk', '--sdk', '-toolchain', '--toolchain'], flags: ['--find', '--run', '--show-sdk-path', '--show-sdk-version', '--show-sdk-build-version', '--show-sdk-platform-path', '--show-sdk-platform-version', '--verbose', '--log', '--no-cache', '--kill-cache'] },
  dtruss: { valued: ['-b', '-n', '-p', '-t', '-W'] },
  valgrind: { valued: [] },
  catchsegv: { valued: [] },
  firejail: { valued: [] },
  'dbus-run-session': { valued: ['--config-file', '--dbus-daemon'] },
  faketime: { valued: ['--date-prog'], positional: 1 },
  proxychains: { valued: ['-f'] },
  proxychains4: { valued: ['-f'] },
  torsocks: { valued: ['-u', '-p', '-a', '-P', '--user', '--pass', '--address', '--port'] },
};

/**
 * GNU's tools as Homebrew names them on macOS beside the system's own (`gsed`, `gcp`, `gtimeout`, `gxargs`). Only
 * those: `gzip`, `gunzip`, `gpg` and `gawk` are tools of their own name.
 */
const GNU_PREFIXED = new Set([
  'base32', 'base64', 'cat', 'chgrp', 'chmod', 'chown', 'chroot', 'cp', 'csplit', 'cut', 'date', 'dd', 'du', 'egrep', 'env', 'fgrep', 'find', 'grep', 'head', 'install',
  'link', 'ln', 'ls', 'mkdir', 'mkfifo', 'mknod', 'mktemp', 'mv', 'nice', 'nohup', 'patch', 'readlink', 'realpath', 'rm', 'rmdir', 'sed', 'shred', 'shuf', 'sort', 'split',
  'stat', 'stdbuf', 'tac', 'tail', 'tar', 'tee', 'timeout', 'touch', 'tr', 'truncate', 'uniq', 'unlink', 'wc', 'xargs',
]);

/**
 * The command a word names, as the guard knows it: its file's name, in any case where the file system finds it in any
 * (`/bin/RM` is rm on macOS), GNU's `g` prefix taken off (`/opt/homebrew/bin/gsed` is sed).
 */
function commandName(word: string): string {
  const name = CASELESS ? path.basename(word).toLowerCase() : path.basename(word);
  return name.startsWith('g') && GNU_PREFIXED.has(name.slice(1)) ? name.slice(1) : name;
}

/** Drops what runs before the command: `VAR=value`, shell keywords, and wrappers with their options. */
function stripPrefixes(argv: string[]): string[] {
  return splitPrefixes(argv).argv;
}

/** What xargs or parallel fill in from their input, as the guard sees it: a value nobody can check. */
const INPUT = '$INPUT';

/** The replace string an option of xargs or parallel sets (`-I {}`, `-I%`, `-i`, `--replace=X`), if it sets one. */
function replaceString(opt: string, next: string | undefined): string | null {
  if (opt === '-I') return next ?? null;
  const m = opt.match(/^(?:-I(.+)|-i(.*)|--replace(?:=(.*))?)$/s);
  return m ? m[1] || m[2] || m[3] || '{}' : null;
}

/** How a wrapper reads one of its option words. */
type OptionRead =
  | { kind: 'skip'; words: number } // a flag, or an option with its value (`-n 5`: 2 words)
  | { kind: 'shell'; value: string; words: number } // `script -c 'git push'`
  | { kind: 'split'; value: string; words: number } // `env -S 'git push'`
  | { kind: 'unknown'; option: string }; // a long option of no list, no `=VALUE`: its value or the command may follow

/** The words help and version options take: none. Every wrapper has them, and with them it runs nothing. */
const ALWAYS_FLAGS = ['--help', '--version'];

/**
 * One option of a wrapper as getopt reads it: a long option by any prefix that names it alone (`--split-str=x`, as
 * GNU tools take it); short options clustered (`-iS 'cmd'`, `-uroot`), the first that takes a value taking the rest of
 * the word, or else the next word.
 */
function readOption(wrapper: Wrapper, opt: string, next: string | undefined): OptionRead {
  const split = wrapper.split ?? [];
  const shell = wrapper.shell ?? [];
  const valued = (o: string, attached: string | null): OptionRead => {
    if (split.includes(o)) return { kind: 'split', value: attached ?? next ?? '', words: attached === null ? 2 : 1 };
    if (shell.includes(o)) return { kind: 'shell', value: attached ?? next ?? '', words: attached === null ? 2 : 1 };
    return { kind: 'skip', words: attached === null ? 2 : 1 };
  };
  if (opt.startsWith('--')) {
    const eq = opt.indexOf('=');
    const key = eq < 0 ? opt : opt.slice(0, eq);
    const attached = eq < 0 ? null : opt.slice(eq + 1);
    const flags = [...(wrapper.flags ?? []), ...ALWAYS_FLAGS];
    const takers = [...split, ...shell, ...wrapper.valued].filter((o) => o.startsWith('--'));
    if (takers.includes(key)) return valued(key, attached);
    if (flags.includes(key)) return { kind: 'skip', words: 1 };
    // A prefix of more than one: the one that runs a command, else one that takes a value, so no command hides as a value.
    const named = [...split, ...shell, ...wrapper.valued, ...flags].filter((o) => o.startsWith('--') && o.startsWith(key));
    const taker = named.find((o) => split.includes(o)) ?? named.find((o) => shell.includes(o)) ?? named.find((o) => takers.includes(o));
    if (taker) return valued(taker, attached);
    if (named.length > 0 || attached !== null || next === undefined) return { kind: 'skip', words: 1 };
    return { kind: 'unknown', option: key };
  }
  if ([...split, ...shell, ...wrapper.valued].includes(opt)) return valued(opt, null);
  for (let k = 1; k < opt.length; k++) {
    const o = `-${opt[k]!}`;
    if (!/^-[A-Za-z0-9]$/.test(o)) break;
    if ([...split, ...shell, ...wrapper.valued].includes(o)) return valued(o, k + 1 < opt.length ? opt.slice(k + 1) : null);
  }
  return { kind: 'skip', words: 1 };
}

/**
 * The command and the variables set for it (`GIT_DIR=x git …`, `env VAR=y …`), past keywords and wrappers; `fed`
 * when xargs or parallel add arguments they read from input. What their replace strings stand for (`xargs -I{} rm
 * {}`, parallel's `{}` and `{.}`) becomes $INPUT. `blind` names the wrapper when what it runs cannot be told: a long
 * option whose value may be the command, or a value or argument that took the last word, leaving no command.
 */
function splitPrefixes(argv: string[]): { env: string[]; argv: string[]; fed: boolean; fromFile: boolean; blind: string | null } {
  const env: string[] = [];
  const holes: (string | RegExp)[] = [];
  const fill = (words: string[]): string[] => words.map((w) => holes.reduce<string>((s, h) => (typeof h === 'string' ? s.split(h).join(INPUT) : s.replace(h, INPUT)), w));
  let fed = false;
  let fromFile = false;
  let blind: string | null = null;
  let i = 0;
  while (i < argv.length) {
    const a = argv[i]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) {
      env.push(a);
      i++;
      continue;
    }
    if (KEYWORDS.has(a)) {
      // `coproc NAME { …; }` names the coprocess.
      i += a === 'coproc' && argv[i + 2] === '{' ? 2 : 1;
      continue;
    }
    // A function's definition (`f() { …; }`, `function f { …; }`): its body is the command.
    if (a === 'function') {
      i += argv[i + 2] === '()' ? 3 : 2;
      continue;
    }
    if (/^[^\s=]+\(\)$/.test(a) || argv[i + 1] === '()') {
      i += argv[i + 1] === '()' ? 2 : 1;
      continue;
    }
    const name = commandName(a);
    const wrapper = Object.hasOwn(WRAPPERS, name) ? WRAPPERS[name] : undefined;
    if (!wrapper) break;
    i++;
    if (name === 'xargs' || name === 'parallel') fed = true;
    if (name === 'parallel') holes.push(/\{[^}]*\}/g);
    let positional = wrapper.positional ?? 0;
    // Whether the last word read was a value or an argument of the wrapper's rather than an option of its own.
    let tookWord = false;
    while (!wrapper.applet && i < argv.length) {
      const opt = argv[i]!;
      if (opt === '--') {
        i++;
        tookWord = false;
        break;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(opt)) {
        env.push(opt); // env VAR=value cmd
        i++;
        tookWord = false;
        continue;
      }
      if (!opt.startsWith('-')) {
        if (positional === 0) break;
        positional--;
        i++;
        tookWord = true;
        continue;
      }
      const read = readOption(wrapper, opt, argv[i + 1]);
      // `env -S 'git push -f'` splits its value into the command and its arguments.
      if (read.kind === 'split') {
        const inner = splitPrefixes([...tokenize(read.value), ...argv.slice(i + read.words)]);
        return { env: [...env, ...inner.env], argv: fill(inner.argv), fed: fed || inner.fed, fromFile: fromFile || inner.fromFile, blind: blind ?? inner.blind };
      }
      // `script -c 'cmd'`, also at the end of a cluster (`-qc`), or `--command=cmd`.
      if (read.kind === 'shell') return { env, argv: fill(['sh', '-c', read.value]), fed, fromFile, blind };
      if (read.kind === 'unknown') blind ??= `${name} ${read.option}`;
      const hole = name === 'xargs' || name === 'parallel' ? replaceString(opt, argv[i + 1]) : null;
      if (hole) holes.push(hole);
      // `-a FILE` and `--arg-file`: what xargs or parallel read is a file's, not a pipe's.
      if ((name === 'xargs' || name === 'parallel') && /^(-[A-Za-z0-9]*a|--arg-file(=.*)?)$/.test(opt)) fromFile = true;
      const words = read.kind === 'skip' ? read.words : 1;
      i += words;
      // `screen -ls`: a value with no word left for it took none.
      tookWord = words === 2 && i <= argv.length;
    }
    // Without a command parallel runs its inputs as commands: the words after one `:::` (checked), or what it reads.
    if (name === 'parallel' && (i >= argv.length || /^:{3,4}\+?$/.test(argv[i]!))) {
      const inputs = argv.slice(i + 1);
      const one = argv[i] === ':::' && !inputs.some((w) => /^:{3,4}\+?$/.test(w));
      return { env, argv: one ? ['sh', '-c', inputs.join('\n')] : ['sh', '-s'], fed, fromFile, blind };
    }
    if (i >= argv.length && tookWord) blind ??= name;
  }
  return { env, argv: fill(argv.slice(i)), fed, fromFile: fromFile || (fed && argv.slice(i).some((w) => /^::::\+?$/.test(w))), blind };
}

interface ResolveInArgs {
  dir: string | null;
  p: string;
  ctx: { home?: string | undefined };
}

/** A path as the shell finds it from dir (`~` and `$HOME` are your home); null if it is relative to a folder not known. */
function resolveIn({ dir, p, ctx }: ResolveInArgs): string | null {
  const home = ctx.home ?? os.homedir();
  const expanded = p.replace(/^~(?=$|\/)/, home).replace(/^\$\{?HOME\}?(?=$|\/)/, home);
  if (path.isAbsolute(expanded)) return path.resolve(expanded);
  return dir === null ? null : path.resolve(dir, expanded);
}

/** Flags of a subcommand, with `--x=y` split and combined short flags (`-rf`) expanded. */
function flagSet(args: string[]): Set<string> {
  const set = new Set<string>();
  for (const a of args) {
    if (a === '--') break;
    if (a.startsWith('--')) set.add(a.split('=')[0]!);
    else if (/^-[A-Za-z]+$/.test(a)) for (const c of a.slice(1)) set.add(`-${c}`);
  }
  return set;
}

function optionValues(args: string[], names: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    for (const n of names) {
      if (a === n && args[i + 1] !== undefined) out.push(args[i + 1]!);
      else if (a.startsWith(`${n}=`)) out.push(a.slice(n.length + 1));
    }
  }
  return out;
}

export type { Segment };
export { INPUT, TOO_MANY_BRACES, UNREADABLE, commandName, flagSet, optionValues, parseOptions, parseSimple, plainWords, resolveIn, simpleCommands, splitPrefixes, stripPrefixes, tokenize, wordsOf, KEYWORDS };
