// The shell, as far as the guard reads it: words (quotes, escapes, braces, `$'…'`), simple commands (`;`, `&&`, `|`,
// subshells, substitutions, heredocs), the redirections of one, and what runs before its command (`VAR=x`, keywords,
// `timeout 60`, `xargs`). No policy and no file system: text in, text out, so it runs under a fuzzer and in every host.
import * as os from 'os';
import * as path from 'path';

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

/** The files a segment redirects output to (`> f`, `>> f`, `2> f`, `&> f`); `/dev/null` and `>&2` are not files. */
function redirectTargets(segment: string): string[] {
  const out: string[] = [];
  const blanked = unquoted(segment);
  for (const m of blanked.matchAll(/(?:^|[^<>])(?:[0-9]|&)?>>?\|?(?!&)/g)) {
    // The target is read from the real text: in `blanked` a quoted target is only spaces.
    const rest = segment.slice(m.index + m[0].length).trimStart();
    let word: string | undefined;
    try {
      word = tokenize(rest)[0];
    } catch {
      word = rest.split(/\s+/)[0];
    }
    if (word && !/^\/dev\/(null|stdout|stderr|tty)$/.test(word)) out.push(word.replace(/[;&|)]+$/, ''));
  }
  // `>& file` and `>&file` write file too (stdout and stderr); `>&2` is a descriptor, not a file.
  for (const m of blanked.matchAll(/(?:^|[^<>])[0-9]?>&(?![0-9-]\s|[0-9-]$)/g)) {
    const rest = segment.slice(m.index + m[0].length).trimStart();
    const word = rest.split(/\s+/)[0];
    if (word && !/^[0-9]+$|^-$/.test(word) && !/^\/dev\/(null|stdout|stderr|tty)$/.test(word)) out.push(word.replace(/[;&|)]+$/, ''));
  }
  return out;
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
 * Splits on `;`, `&&`, `||`, `|`, `&` and newlines outside quotes; drops heredoc bodies and comments. A command after
 * `&&` is marked as one that runs only if the command before it succeeded, unless a subshell came between.
 */
function simpleCommands(command: string): Segment[] {
  // A `\` at the end of a line continues the command: `git \⏎ push -f` is one command.
  const lines = command.replace(/\\\r?\n/g, ' ').split('\n');
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    kept.push(line);
    // `<<<` is a here-string, not a heredoc: the lines after it are commands.
    const heredoc = unquoted(line).match(/(?<!<)<<(?!<)-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/);
    if (heredoc) {
      const end = heredoc[2];
      while (i + 1 < lines.length && lines[i + 1]!.trim() !== end) i++;
      i++; // the terminator line
    }
  }

  // `$(…)` and `` `…` `` run as commands of their own, inside double quotes too; in the command around them they leave
  // `$SUBST`, a value nobody can check (so `rm -r $(pwd)/..` is refused). A process substitution (`<(…)`, `>(…)`)
  // leaves the path the shell gives it, `/dev/fd/63`. A plain `( … )` subshell leaves nothing, and an empty one `()`,
  // which is a function's definition (`f() { …; }`).
  const SUBST = '$SUBST';
  const PIPE = '/dev/fd/63';
  const segments: Segment[] = [];
  const stack: { outer: string; quote: string | null; close: string; leaves: string | null; and: boolean }[] = [];
  let current = '';
  let quote: string | null = null;
  // Whether current runs only once the command before it succeeded; whether a subshell ran inside it, so that what
  // follows its `&&` follows the subshell, not the last command in it (`(cd x && y) && z` runs z here).
  let and = false;
  let nested = false;
  const open = (close: string, leaves: string | null): void => {
    stack.push({ outer: current, quote, close, leaves, and });
    current = '';
    quote = null;
    and = false;
  };
  const text = kept.join('\n');
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const top = stack[stack.length - 1];
    if (top && quote === null && ch === top.close) {
      const empty = !current.trim();
      segments.push({ text: current, and, piped: false });
      stack.pop();
      current = top.outer + (top.leaves ?? (empty ? '()' : ''));
      quote = top.quote;
      and = top.and;
      nested = true;
      continue;
    }
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      continue;
    }
    // $'…' takes backslash escapes, so `$'\''` does not end it.
    if (quote === "$'") {
      if (ch === '\\') current += ch + (text[++i] ?? '');
      else {
        current += ch;
        if (ch === "'") quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') current += ch + (text[++i] ?? '');
      else if (ch === '`') open('`', SUBST);
      else if (ch === '$' && text[i + 1] === '(') {
        i++;
        open(')', SUBST);
      } else {
        current += ch;
        if (ch === '"') quote = null;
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
    } else if (ch === '#' && (current === '' || /\s$/.test(current))) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++;
    } else if (ch === '`') {
      open('`', SUBST);
    } else if (ch === '$' && text[i + 1] === '(') {
      i++;
      open(')', SUBST);
    } else if (ch === '(' && /[<>]$/.test(current)) {
      current = current.slice(0, -1);
      open(')', PIPE);
    } else if (ch === '(') {
      open(')', null);
    } else if ((ch === '&' && (text[i + 1] === '>' || current.endsWith('>'))) || (ch === '|' && current.endsWith('>'))) {
      // Part of a redirection, not a separator: `&> f`, `>& f`, `>| f` write f.
      current += ch;
    } else if (ch === ';' || ch === '\n' || ch === '|' || ch === '&' || ch === ')') {
      const twice = (ch === '|' || ch === '&') && text[i + 1] === ch;
      segments.push({ text: current, and, piped: ch === '|' && !twice });
      and = ch === '&' && twice && !nested;
      nested = false;
      current = '';
      if (twice) i++;
      else if (ch === '|' && text[i + 1] === '&') i++; // |& pipes stderr too
    } else current += ch;
  }
  segments.push({ text: current, and, piped: false });
  // Unclosed substitutions: what was around them is still a command.
  while (stack.length) segments.push({ text: stack.pop()!.outer, and: false, piped: false });
  return segments.map((s) => ({ text: s.text.trim(), and: s.and, piped: s.piped })).filter((s) => s.text);
}

/** The line with quoted text blanked out, so `echo "<<EOF"` is not taken for a heredoc. */
function unquoted(line: string): string {
  return line.replace(/\$'(?:[^'\\]|\\.)*'|'[^']*'|"(?:[^"\\]|\\.)*"/g, (m) => ' '.repeat(m.length));
}

/**
 * The words of a command without its redirections (`2>/dev/null`, `> out.txt`, `2>&1`, `< in`, `<< EOF`): they are
 * not arguments, so `git branch -a 2>/dev/null` lists branches rather than creating one. The files written are checked
 * apart, from the segment's text. A here-string (`<<< 'text'`) is what the command reads.
 */
function withoutRedirects(argv: string[]): { words: string[]; herestring: string | null } {
  const out: string[] = [];
  let herestring: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const here = a.match(/^\d*<<<(.*)$/s);
    if (here) herestring = here[1] || (argv[++i] ?? '');
    else if (/^(?:\d*|&)(?:>>?|<<-?|<>?)[|&]?$/.test(a)) i++; // the operator alone: its target is the next word
    else if (!/^(?:\d*|&)(?:>>?|<<-?|<>?)[|&]?\S+$/.test(a)) out.push(a);
  }
  return { words: out, herestring };
}

/** Words that come before the command itself: shell keywords (`coproc` runs it in the background). */
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'while', 'until', 'do', '!', '{', '}', 'coproc']);

/**
 * Commands that run the command in their arguments, and the options of theirs that take a value. `positional` is how
 * many plain arguments come before the command (`timeout DURATION cmd`); `shell`, the options whose value is a
 * command line a shell runs (`script -c 'git push'`).
 */
const WRAPPERS: Record<string, { valued: string[]; positional?: number; shell?: string[]; applet?: true }> = {
  sudo: { valued: ['-u', '-g', '-h', '-p', '-C', '-D', '-r', '-t', '-U'] },
  command: { valued: [] },
  builtin: { valued: [] },
  exec: { valued: ['-a'] },
  env: { valued: ['-u', '-C', '-S', '--unset', '--chdir', '--split-string'] },
  nohup: { valued: [] },
  nice: { valued: ['-n', '--adjustment'] },
  ionice: { valued: ['-c', '-n', '-p', '--class', '--classdata'] },
  timeout: { valued: ['-s', '-k', '--signal', '--kill-after'], positional: 1 },
  // They run their first argument as a command of their own (`busybox rm -f x`); what comes first is the command,
  // an option of theirs too (`busybox --install`).
  busybox: { valued: [], applet: true },
  toybox: { valued: [], applet: true },
  stdbuf: { valued: ['-i', '-o', '-e'] },
  // `-i`, `-e` and `-l` take their value attached, if any.
  xargs: { valued: ['-I', '-n', '-P', '-L', '-d', '-E', '-s', '-a', '--max-args', '--max-procs', '--delimiter', '--arg-file', '--max-lines', '--max-chars', '--eof', '--process-slot-var'] },
  parallel: {
    valued: ['-j', '--jobs', '-S', '--sshlogin', '--sshloginfile', '--slf', '-a', '--arg-file', '--colsep', '-C', '-d', '--delimiter', '-E', '-I', '--joblog', '--results', '--res', '--tmpdir', '-n', '--max-args', '-N', '-L', '--max-lines', '--delay', '--timeout', '--memfree', '--load', '--tagstring', '--workdir', '--wd', '--basefile', '--bf', '--return', '--transferfile', '--tf', '--env', '--profile', '-J', '--halt', '--retries'],
  },
  caffeinate: { valued: ['-t', '-w'] },
  chrt: { valued: [], positional: 1 },
  taskset: { valued: [], positional: 1 },
  doas: { valued: ['-u', '-C'] },
  time: { valued: ['-f', '-o', '--format', '--output'] },
  watch: { valued: ['-n', '--interval', '-q', '--equexit'] },
  npx: { valued: ['-p', '--package', '-w', '--workspace', '--prefix', '--registry', '--cache', '--userconfig'], shell: ['-c', '--call'] },
  pnpx: { valued: [] },
  bunx: { valued: ['-p', '--package'] },
  uvx: { valued: ['--from', '--with', '--python', '-p', '--index', '--index-url', '--extra-index-url', '--env-file', '--directory', '--with-requirements'] },
  corepack: { valued: [] },
  flock: { valued: ['-w', '--wait', '--timeout', '-E', '--conflict-exit-code'], positional: 1, shell: ['-c', '--command'] },
  script: { valued: ['-t', '-T', '-I', '-O', '-B', '-E', '--timing', '--log-io', '--log-in', '--log-out', '--echo'], positional: 1, shell: ['-c', '--command'] },
  setsid: { valued: [] },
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
  xcrun: { valued: ['-sdk', '--sdk', '-toolchain', '--toolchain'] },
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

/** The command a word names, as the guard knows it: its file's name, GNU's `g` prefix taken off (`/opt/homebrew/bin/gsed` is sed). */
function commandName(word: string): string {
  const name = path.basename(word);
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

/**
 * The command and the variables set for it (`GIT_DIR=x git …`, `env VAR=y …`), past keywords and wrappers; `fed`
 * when xargs or parallel add arguments they read from input. What their replace strings stand for (`xargs -I{} rm
 * {}`, parallel's `{}` and `{.}`) becomes $INPUT.
 */
function splitPrefixes(argv: string[]): { env: string[]; argv: string[]; fed: boolean; fromFile: boolean } {
  const env: string[] = [];
  const holes: (string | RegExp)[] = [];
  const fill = (words: string[]): string[] => words.map((w) => holes.reduce<string>((s, h) => (typeof h === 'string' ? s.split(h).join(INPUT) : s.replace(h, INPUT)), w));
  let fed = false;
  let fromFile = false;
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
    while (!wrapper.applet && i < argv.length) {
      const opt = argv[i]!;
      if (opt === '--') {
        i++;
        break;
      }
      // `env -S 'git push -f'` splits its value into the command and its arguments.
      const split = name === 'env' ? opt.match(/^(?:-S|--split-string)(?:=?)(.*)$/s) : null;
      if (split) {
        const value = split[1] || argv[i + 1] || '';
        const rest = argv.slice(i + (split[1] ? 1 : 2));
        const inner = splitPrefixes([...tokenize(value), ...rest]);
        return { env: [...env, ...inner.env], argv: fill(inner.argv), fed: fed || inner.fed, fromFile: fromFile || inner.fromFile };
      }
      // `script -c 'cmd'`, also at the end of a cluster (`-qc`), or `--command=cmd`.
      const long = opt.match(/^(--[^=]+)=(.*)$/s);
      const shell = wrapper.shell?.some((s) => s === (long ? long[1] : opt) || (/^-[A-Za-z]$/.test(s) && /^-[A-Za-z]+$/.test(opt) && opt.endsWith(s[1]!)));
      if (shell) return { env, argv: fill(['sh', '-c', long ? long[2]! : (argv[i + 1] ?? '')]), fed, fromFile };
      const hole = name === 'xargs' || name === 'parallel' ? replaceString(opt, argv[i + 1]) : null;
      if (hole) holes.push(hole);
      // `-a FILE` and `--arg-file`: what xargs or parallel read is a file's, not a pipe's.
      if ((name === 'xargs' || name === 'parallel') && /^(-[A-Za-z0-9]*a|--arg-file(=.*)?)$/.test(opt)) fromFile = true;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(opt)) {
        env.push(opt); // env VAR=value cmd
        i++;
      } else if (opt.startsWith('-')) {
        // A cluster of short options ending with one that takes a value (`screen -dmS name`) takes the next word.
        i += wrapper.valued.includes(opt) || (/^-[A-Za-z]{2,}$/.test(opt) && wrapper.valued.includes(`-${opt.slice(-1)}`)) ? 2 : 1;
      } else if (positional > 0) {
        positional--;
        i++;
      } else break;
    }
    // Without a command parallel runs its inputs as commands: the words after one `:::` (checked), or what it reads.
    if (name === 'parallel' && (i >= argv.length || /^:{3,4}\+?$/.test(argv[i]!))) {
      const inputs = argv.slice(i + 1);
      const one = argv[i] === ':::' && !inputs.some((w) => /^:{3,4}\+?$/.test(w));
      return { env, argv: one ? ['sh', '-c', inputs.join('\n')] : ['sh', '-s'], fed, fromFile };
    }
  }
  return { env, argv: fill(argv.slice(i)), fed, fromFile: fromFile || (fed && argv.slice(i).some((w) => /^::::\+?$/.test(w))) };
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
export { INPUT, TOO_MANY_BRACES, commandName, flagSet, optionValues, parseOptions, plainWords, redirectTargets, resolveIn, simpleCommands, splitPrefixes, stripPrefixes, tokenize, unquoted, withoutRedirects, wordsOf, KEYWORDS };
