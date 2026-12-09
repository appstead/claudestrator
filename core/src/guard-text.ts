// What a text tool's script does, for the Bash guard (guard.ts): the files `sed` and `awk` write, and whether they run
// a command, read from their scripts as the tools parse them.
import { FROM_SERVER } from './guard-paths';

/**
 * The long option a word names, as getopt reads it: the option itself, or the only one it abbreviates (`--in-pl` is
 * `--in-place`). Undefined for none or several: the command refuses it.
 */
function longOption(written: string, names: readonly string[]): string | undefined {
  if (names.includes(written)) return written;
  const candidates = names.filter((n) => n.startsWith(written));
  return candidates.length === 1 ? candidates[0] : undefined;
}

/** GNU sed's long options, against which an abbreviation is read. */
const SED_LONG = ['--binary', '--debug', '--expression', '--file', '--follow-symlinks', '--help', '--in-place', '--line-length', '--null-data', '--zero-terminated', '--posix', '--quiet', '--silent', '--regexp-extended', '--sandbox', '--separate', '--unbuffered', '--version'];

/** A sed command line: its scripts (each -e/--expression, else the first plain word), the files of -f/--file, the files it reads (or, with -i, rewrites), and whether it edits in place. */
interface SedCommand {
  scripts: string[];
  scriptFiles: string[];
  files: string[];
  inPlace: boolean;
}

/**
 * A sed command line both ways seds read it: GNU's, which takes options anywhere (`sed 's/a/b/' -i f`), and BSD's (the
 * macOS one) and POSIXLY_CORRECT GNU's, which stop at the first word that is none (`sed 's/a/b/w x' -e f` runs the
 * first script on a file named -e). What either reading finds, the command may do.
 */
const sedReadings = (args: string[]): SedCommand[] => [parseSed(args, true), parseSed(args, false)];

/**
 * A sed command line as one sed reads it: `-e` and `-f` take the rest of a cluster or the next word (`-es/a/b/`, `-ne p`).
 * `gnu`: options anywhere, `-l` takes a value, `-i` only an attached suffix. Else BSD's reading: options up to the first
 * plain word, and `-i`/`-I` take the next word as their suffix when none is attached (`-i ''`, `-i .bak`).
 */
function parseSed(args: string[], gnu: boolean): SedCommand {
  const scripts: string[] = [];
  const scriptFiles: string[] = [];
  const plain: string[] = [];
  let inPlace = false;
  let ended = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    // The empty word is BSD's suffix of `-i ''`: no file.
    if (a === '' && gnu) continue;
    if (ended || a === '-' || !a.startsWith('-')) {
      plain.push(a);
      if (!gnu) ended = true;
    } else if (a === '--') ended = true;
    else if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = longOption(eq === -1 ? a : a.slice(0, eq), SED_LONG);
      const value = (): string => (eq === -1 ? (args[++i] ?? '') : a.slice(eq + 1));
      if (name === '--expression') scripts.push(value());
      else if (name === '--file') scriptFiles.push(value());
      else if (name === '--line-length' && eq === -1) i++;
      else if (name === '--in-place') inPlace = true;
    } else {
      for (let j = 1; j < a.length; j++) {
        const c = a[j]!;
        if (c === 'e' || c === 'f' || (gnu && c === 'l')) {
          const value = a.slice(j + 1) || (args[++i] ?? '');
          if (c === 'e') scripts.push(value);
          else if (c === 'f') scriptFiles.push(value);
          break;
        }
        // GNU's -i and BSD's -I (each file on its own) edit in place.
        if (c === 'i' || c === 'I') {
          inPlace = true;
          if (!gnu && j === a.length - 1) i++;
          break;
        }
      }
    }
  }
  if (!scripts.length && !scriptFiles.length && plain.length) scripts.push(plain.shift()!);
  return { scripts, scriptFiles, files: plain, inPlace };
}

/** How far a class, an equivalence or a collating element of a bracket expression (`[:alpha:]`, `[=a=]`, `[.-.]`) is looked for: they are short. */
const CLASS_MAX = 32;

/**
 * Just past the `]` that closes a bracket expression whose `[` is just before `from` (`[^]a/]`, `[[:alpha:]/]`), or -1
 * when the line ends first.
 */
function bracketEnd(text: string, from: number): number {
  let i = from;
  if (text[i] === '^') i++;
  if (text[i] === ']') i++;
  while (i < text.length && text[i] !== '\n') {
    const c = text[i]!;
    if (c === ']') return i + 1;
    if (c === '[' && /[:.=]/.test(text[i + 1] ?? '')) {
      const close = text.slice(i + 2, i + 2 + CLASS_MAX).indexOf(`${text[i + 1]}]`);
      if (close !== -1) {
        i += close + 4;
        continue;
      }
    }
    i++;
  }
  return -1;
}

/**
 * What a sed script does that the guard must see: whether it runs a command (the `e` command, the `e` flag of `s`) and
 * the files it writes (`w file`, `W file`, the `w` flag of `s`; a name runs to the end of the line). Read both ways a
 * `/` in a bracket expression of a regex is read (`/a[/]b/`: GNU's, BSD's and BusyBox's sed take it for a character):
 * what either reading finds, it does.
 */
function sedEffects(script: string): { runs: boolean; writes: string[] } {
  const readings = [sedRead(script, true), sedRead(script, false)];
  return { runs: readings.some((r) => r.runs), writes: [...new Set(readings.flatMap((r) => r.writes))] };
}

/**
 * A sed script read as sed reads it, command by command: an address (`3`, `$`, `0~2`, `/re/I`, `\,re,`, then `,` and a
 * second one) comes first, and its shapes are many, so it is skipped by shape and not by a pattern that would miss one.
 * `brackets`: a delimiter inside a regex's bracket expression does not end it.
 */
function sedRead(script: string, brackets: boolean): { runs: boolean; writes: string[] } {
  const writes: string[] = [];
  let runs = false;
  let i = 0;
  const n = script.length;
  // The end of a line where a bracket expression was found not to close: none after it on that line does either.
  let unclosed = -1;
  const space = (): void => {
    while (i < n && (script[i] === ' ' || script[i] === '\t')) i++;
  };
  const digits = (): boolean => {
    const from = i;
    while (i < n && script[i]! >= '0' && script[i]! <= '9') i++;
    return i > from;
  };
  /** To just past the next unescaped `delimiter`; in a regex (`regex`), past bracket expressions too. */
  const past = (delimiter: string, regex = false): void => {
    while (i < n) {
      const c = script[i++]!;
      if (c === '\\') i++;
      else if (c === delimiter) return;
      else if (regex && brackets && c === '[' && i > unclosed) {
        const end = bracketEnd(script, i);
        if (end !== -1) i = end;
        else {
          const eol = script.indexOf('\n', i);
          unclosed = eol === -1 ? n : eol;
        }
      }
    }
  };
  const restOfLine = (): string => {
    const from = i;
    while (i < n && script[i] !== '\n') i++;
    return script.slice(from, i);
  };
  const address = (): boolean => {
    const c = script[i];
    if (c === undefined) return false;
    if (digits()) {
      if (script[i] === '~') {
        i++;
        digits();
      }
      return true;
    }
    if (c === '$') {
      i++;
      return true;
    }
    if (c === '/' || (c === '\\' && i + 1 < n)) {
      const delimiter = c === '/' ? '/' : script[i + 1]!;
      i += c === '/' ? 1 : 2;
      past(delimiter, true);
      while (script[i] === 'I' || script[i] === 'M') i++;
      return true;
    }
    return false;
  };
  while (i < n) {
    while (i < n && /[\s;]/.test(script[i]!)) i++;
    if (i >= n) break;
    if (script[i] === '#') {
      restOfLine();
      continue;
    }
    if (address()) {
      space();
      if (script[i] === ',') {
        i++;
        space();
        if ((script[i] === '+' || script[i] === '~') && /\d/.test(script[i + 1] ?? '')) {
          i++;
          digits();
        } else address();
      }
    }
    space();
    while (script[i] === '!') {
      i++;
      space();
    }
    const command = script[i++];
    switch (command) {
      case 'e':
        runs = true;
        restOfLine();
        break;
      case 'w':
      case 'W': {
        const name = restOfLine().trim();
        if (name) writes.push(name);
        break;
      }
      case 's': {
        const delimiter = script[i++];
        if (delimiter === undefined) break;
        past(delimiter, true);
        past(delimiter);
        while (i < n && !/[;\n}]/.test(script[i]!)) {
          const flag = script[i++]!;
          if (flag === 'e') runs = true;
          else if (flag === 'w') {
            const name = restOfLine().trim();
            if (name) writes.push(name);
            break;
          }
        }
        break;
      }
      case 'y': {
        const delimiter = script[i++];
        if (delimiter === undefined) break;
        past(delimiter);
        past(delimiter);
        break;
      }
      // Text to the end of the line, a file to read: neither runs nor writes.
      case 'a':
      case 'i':
      case 'c':
      case 'r':
      case 'R':
        restOfLine();
        break;
      // A label. GNU sed ends it at `;` or a space (`:a;N;$!ba`) and reads a command after it; BSD sed reads it to the
      // end of the line. Read as GNU sed does, what follows is a command: from BSD's reading, at most one refused more.
      case ':':
      case 'b':
      case 't':
      case 'T':
        space();
        while (i < n && !/[\s;}]/.test(script[i]!)) i++;
        break;
      default:
        break;
    }
  }
  return { runs, writes };
}

/** gawk's long options (mawk and BusyBox awk know fewer), against which an abbreviation is read. */
const AWK_LONG = ['--assign', '--bignum', '--characters-as-bytes', '--copyright', '--csv', '--debug', '--dump-variables', '--exec', '--field-separator', '--file', '--gen-pot', '--help', '--include', '--lint', '--lint-old', '--load', '--no-optimize', '--non-decimal-data', '--optimize', '--persist', '--posix', '--pretty-print', '--profile', '--re-interval', '--sandbox', '--source', '--traditional', '--use-lc-numeric', '--version'];

/** The long options of awk that take the next word when no `=value` is attached. */
const AWK_LONG_VALUED = new Set(['--assign', '--exec', '--field-separator', '--file', '--include', '--load', '--source']);

/** The short options of awk that take a value (the rest of the word, or the next word), and those that take one only attached. */
const AWK_VALUED = 'fFveEilW';
const AWK_OPTIONAL = 'dDopL';

/**
 * The options awk is not run with: they load native code, take options in a form the guard does not read, write a file
 * of their own (by default in the folder it runs in), or start the debugger, which reads commands.
 */
const AWK_REFUSED: Record<string, string> = {
  '-l': 'loads a native extension, code the guard cannot read',
  '--load': 'loads a native extension, code the guard cannot read',
  '-W': 'takes an option in the -W form, which the guard does not read: write it as a gawk long option',
  '-d': 'writes its variables to a file',
  '--dump-variables': 'writes its variables to a file',
  '-o': 'writes the program to a file',
  '--pretty-print': 'writes the program to a file',
  '-p': 'writes a profile to a file',
  '--profile': 'writes a profile to a file',
  '-D': 'starts the debugger, which reads commands',
  '--debug': 'starts the debugger, which reads commands',
  '--persist': 'keeps its data in a file',
};

/** An awk command line read as awk reads it. */
interface AwkCommand {
  /** The files of -f, -E, --file and --exec. */
  files: string[];
  /** The texts of -e and --source, else the first plain word. */
  programs: string[];
  /** The words after the program: files to read, or `var=value`. */
  operands: string[];
  /** What -i and --include name. */
  includes: string[];
  /** Why the command is not run as written, if an option says so. */
  refused: string | null;
}

/**
 * An awk command line: options as letters (`-f FILE`, `-fFILE`, in a cluster) and by name (`--file FILE`, `--file=FILE`,
 * an abbreviation), up to the first word that is none: every awk stops there (`awk 'prog' -f x` runs prog on a file
 * named -f), so what follows is operands, and that word the program when no -f or -e gave one.
 */
function awkCommand(args: string[]): AwkCommand {
  const files: string[] = [];
  const programs: string[] = [];
  const plain: string[] = [];
  const includes: string[] = [];
  const refusals: string[] = [];
  const take = (name: string, value: string): void => {
    if (name === '-f' || name === '--file' || name === '-E' || name === '--exec') files.push(value);
    else if (name === '-e' || name === '--source') programs.push(value);
    else if (name === '-i' || name === '--include') includes.push(value);
    const refused = AWK_REFUSED[name];
    if (refused !== undefined) refusals.push(`${name} ${refused}`);
  };
  let ended = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (ended || a === '-' || !a.startsWith('-')) {
      plain.push(a);
      ended = true;
      continue;
    }
    if (a === '--') {
      ended = true;
      continue;
    }
    // The one-true-awk's own words, not clusters of letters (`-safe` is no -f).
    if (a === '-safe' || a === '-version') continue;
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = longOption(eq === -1 ? a : a.slice(0, eq), AWK_LONG);
      if (name === undefined) refusals.push(`${a} is not an option the guard knows`);
      else take(name, eq !== -1 ? a.slice(eq + 1) : AWK_LONG_VALUED.has(name) ? (args[++i] ?? '') : '');
      continue;
    }
    for (let j = 1; j < a.length; j++) {
      const c = a[j]!;
      if (AWK_VALUED.includes(c)) {
        take(`-${c}`, a.slice(j + 1) || (args[++i] ?? ''));
        break;
      }
      if (AWK_OPTIONAL.includes(c)) {
        take(`-${c}`, a.slice(j + 1));
        break;
      }
    }
  }
  const given = files.length > 0 || programs.length > 0;
  return { files, programs: given ? programs : plain.slice(0, 1), operands: given ? plain : plain.slice(1), includes, refused: refusals[0] ?? null };
}

/** gawk's inplace, which rewrites each file awk reads with what it prints. */
const isInplace = (name: string): boolean => /^inplace(\.awk)?$/.test(name);

interface AwkToken {
  kind: 'string' | 'regex' | 'number' | 'name' | 'at' | 'op' | 'newline';
  text: string;
}

/** Words after which a `/` starts a regex: they come where an operand does not end. */
const AWK_KEYWORDS = new Set(['BEGIN', 'END', 'BEGINFILE', 'ENDFILE', 'function', 'func', 'if', 'else', 'while', 'for', 'do', 'break', 'continue', 'next', 'nextfile', 'exit', 'return', 'delete', 'print', 'printf', 'in', 'switch', 'case', 'default']);

/** Words after which awks differ on whether a `/` divides or starts a regex. */
const AWK_UNCLEAR = new Set(['getline', 'length']);

/**
 * An awk program as tokens, its strings, regexes and comments read as awk reads them, so that a `|`, a `>` or a `"` in
 * one is not taken for code, nor code for one. Whether a `/` divides or starts a regex depends on what comes before it
 * (an operand, a condition's `)`, a keyword); `unclear` where awks differ. `brackets`: a `/` in a bracket expression
 * (`/[^/]+$/`) does not end the regex, as gawk and mawk read it; BusyBox and older one-true-awks end it there.
 */
function awkTokens(text: string, brackets: boolean): { tokens: AwkToken[]; unclear: boolean } {
  const tokens: AwkToken[] = [];
  let unclear = false;
  // Whether what came last ends an operand (a `/` after it divides), or is a word after which awks differ.
  let operand: boolean | 'unclear' = false;
  // Whether each open parenthesis is a condition's (`if (`, `while (`): a `/` after its `)` starts a regex.
  const parens: boolean[] = [];
  const n = text.length;
  let i = 0;
  const push = (kind: AwkToken['kind'], from: number): void => {
    tokens.push({ kind, text: text.slice(from, i) });
  };
  /** To just past the closing `end`; a backslash escapes what follows it, and a newline ends it too (awk refuses that). */
  const literal = (end: string, inBrackets: boolean): void => {
    let bracket = false;
    while (i < n && text[i] !== '\n') {
      const c = text[i++]!;
      if (c === '\\') i++;
      else if (bracket && c === '[' && /[:.=]/.test(text[i] ?? '')) {
        // `[:alpha:]` and the like, inside a bracket expression: short, so looked for over a few characters only.
        const close = text.slice(i + 1, i + 1 + CLASS_MAX).indexOf(`${text[i]}]`);
        if (close !== -1) i += close + 3;
      } else if (bracket && c === ']') bracket = false;
      else if (inBrackets && !bracket && c === '[') {
        bracket = true;
        if (text[i] === '^') i++;
        if (text[i] === ']') i++;
      } else if (!bracket && c === end) return;
    }
  };
  while (i < n) {
    const c = text[i]!;
    const from = i;
    if (c === ' ' || c === '\t' || c === '\r') i++;
    else if (c === '\\' && /^\r?\n/.test(text.slice(i + 1, i + 3))) i += text[i + 1] === '\n' ? 2 : 3;
    else if (c === '#') while (i < n && text[i] !== '\n') i++;
    else if (c === '\n') {
      i++;
      push('newline', from);
      operand = false;
    } else if (c === '"') {
      i++;
      literal('"', false);
      push('string', from);
      operand = true;
    } else if (c === '/' && operand === false) {
      i++;
      literal('/', brackets);
      push('regex', from);
      operand = true;
    } else if (/[A-Za-z_]/.test(c)) {
      while (i < n && /\w/.test(text[i]!)) i++;
      // gawk's namespaces: `ns::name`.
      while (text.startsWith('::', i) && /[A-Za-z_]/.test(text[i + 2] ?? '')) for (i += 2; i < n && /\w/.test(text[i]!); ) i++;
      const word = text.slice(from, i);
      push('name', from);
      operand = AWK_KEYWORDS.has(word) ? false : AWK_UNCLEAR.has(word) ? 'unclear' : true;
    } else if (/\d/.test(c) || (c === '.' && /\d/.test(text[i + 1] ?? ''))) {
      while (i < n && /[\w.]/.test(text[i]!)) i++;
      push('number', from);
      operand = true;
    } else if (c === '@') {
      i++;
      // gawk's typed regex (`@/re/`): the regex follows.
      if (text[i] === '/') operand = false;
      else {
        while (i < n && /[\w:]/.test(text[i]!)) i++;
        tokens.push({ kind: 'at', text: text.slice(from + 1, i) });
        operand = false;
      }
    } else if (c === '(') {
      const last = tokens[tokens.length - 1];
      parens.push(last?.kind === 'name' && ['if', 'while', 'for', 'switch'].includes(last.text));
      i++;
      push('op', from);
      operand = false;
    } else if (c === ')') {
      i++;
      push('op', from);
      operand = !(parens.pop() ?? false);
    } else if (c === ']') {
      i++;
      push('op', from);
      operand = true;
    } else if (c === '$') {
      i++;
      push('op', from);
      operand = 'unclear';
    } else if ((c === '+' || c === '-') && text[i + 1] === c) {
      // After an operand it is x++ and x stays one; before one it is ++x.
      i += 2;
      push('op', from);
      if (operand !== true) operand = false;
    } else {
      if (c === '/' && operand === 'unclear') unclear = true;
      i += ['||', '&&', '|&', '>>', '>=', '<=', '==', '!=', '!~', '+=', '-=', '*=', '/=', '%=', '^=', '**'].includes(text.slice(i, i + 2)) ? 2 : 1;
      push('op', from);
      operand = false;
    }
  }
  return { tokens, unclear };
}

/** A print or printf statement being read: the bracket depth it starts at, and what follows its `>` once one came. */
interface AwkPrint {
  depth: number;
  target: AwkToken[] | null;
  done: boolean;
}

/**
 * The files print and printf statements redirect their output to (`> "file"`, `>> "file"`; FROM_SERVER for a name built
 * at run time), in one pass over the tokens. A statement runs to its `;`, a `}`, the bracket that closes what it is in,
 * or the newline that ends it (not one after `,`, `{`, `&&`, `||`, `do` or `else`, nor one inside its brackets). Its
 * target is what follows its first `>` outside its brackets, a file's name when that is one plain string.
 */
function awkRedirects(tokens: AwkToken[]): string[] {
  const writes: string[] = [];
  const open = new Map<number, AwkPrint[]>();
  let collecting: AwkPrint[] = [];
  const finish = (p: AwkPrint): void => {
    if (p.done) return;
    p.done = true;
    if (p.target === null) return;
    const only = p.target.length === 1 ? p.target[0]! : undefined;
    writes.push(only?.kind === 'string' && /^"[^"\\]*"$/.test(only.text) ? only.text.slice(1, -1) : FROM_SERVER);
  };
  const close = (depth: number): void => {
    for (const p of open.get(depth) ?? []) finish(p);
    open.delete(depth);
  };
  let depth = 0;
  let last: AwkToken | undefined;
  for (const t of tokens) {
    if (t.kind === 'newline') {
      const continues = last !== undefined && ((last.kind === 'op' && [',', '{', '&&', '||'].includes(last.text)) || (last.kind === 'name' && (last.text === 'do' || last.text === 'else')));
      if (!continues) close(depth);
      continue;
    }
    last = t;
    const op = t.kind === 'op' ? t.text : '';
    if (op === '}') {
      for (const d of [...open.keys()]) close(d);
      continue;
    }
    if (op === ';') close(depth);
    else if (op === ')' || op === ']') close(depth--);
    // A token of every statement still open: the target of those past their `>`, a name that cannot be one past the first.
    for (const p of collecting) {
      p.target!.push(t);
      if (p.target!.length > 1) finish(p);
    }
    collecting = collecting.filter((p) => !p.done);
    if (op === '(' || op === '[') depth++;
    else if (op === '>' || op === '>>') {
      for (const p of open.get(depth) ?? []) {
        if (p.target !== null || p.done) continue;
        p.target = [];
        collecting.push(p);
      }
    } else if (t.kind === 'name' && (t.text === 'print' || t.text === 'printf')) {
      const p: AwkPrint = { depth, target: null, done: false };
      open.set(depth, [...(open.get(depth) ?? []), p]);
    }
  }
  for (const d of [...open.keys()]) close(d);
  return writes;
}

/** Whether a regex token (`/a[/`) leaves a bracket expression open: an awk that reads it so refuses the program, before it runs any of it. */
function bracketOpen(regex: string): boolean {
  const body = regex.length > 1 && regex.endsWith('/') ? regex.slice(1, -1) : regex.slice(1);
  for (let k = 0; k < body.length; k++) {
    if (body[k] === '\\') k++;
    else if (body[k] === '[') {
      const end = bracketEnd(body, k + 1);
      if (end === -1) return true;
      k = end - 1;
    }
  }
  return false;
}

/** What an awk program does that the guard must see: commands it runs, files it writes, files it includes or loads. */
interface AwkProgram {
  runs: boolean;
  writes: string[];
  includes: string[];
  loads: boolean;
  unclear: boolean;
}

/**
 * An awk program read both ways awks read a `/` in a bracket expression: what either reading finds, it does. The other
 * reading (BusyBox, older one-true-awks: `/a[/` ends the regex) counts only for a program those awks run: one where it
 * leaves a bracket expression open they refuse whole, before BEGIN.
 */
function awkProgram(text: string): AwkProgram {
  const program: AwkProgram = { runs: false, writes: [], includes: [], loads: false, unclear: false };
  for (const brackets of [true, false]) {
    const { tokens, unclear } = awkTokens(text, brackets);
    if (!brackets && tokens.some((t) => t.kind === 'regex' && bracketOpen(t.text))) continue;
    // A `/` after getline or length: gawk and mawk decide; an awk that reads brackets otherwise refuses most such programs.
    if (brackets) program.unclear = unclear;
    // `system (`, also in what was read as a regex, which an awk may read as code: only a string's text is not.
    if (/\bsystem\s*\(/.test(tokens.filter((t) => t.kind !== 'string').map((t) => t.text).join(' '))) program.runs = true;
    program.writes.push(...awkRedirects(tokens));
    for (const [k, t] of tokens.entries()) {
      const next = tokens[k + 1];
      if (t.kind === 'op' && (t.text === '|' || t.text === '|&')) program.runs = true;
      else if (t.kind === 'at') {
        if (t.text === 'load') program.loads = true;
        else if (t.text === 'include') program.includes.push(next?.kind === 'string' ? next.text.slice(1, -1) : '');
        // `@namespace "x"` names a namespace; any other `@f(…)` calls the function f holds the name of, a built-in one too.
        else if (t.text !== 'namespace') program.runs = true;
      }
    }
  }
  return program;
}

/**
 * Why an awk command is refused, given its programs (the files of -f read into `texts` too), and the files it writes:
 * those its print and printf name, and with gawk's inplace the files it reads.
 */
function awkEffects(command: AwkCommand, texts: string[]): { reason: string | null; writes: string[] } {
  const programs = texts.map(awkProgram);
  const includes = [...command.includes, ...programs.flatMap((p) => p.includes)];
  const writes = programs.flatMap((p) => p.writes);
  if (includes.some(isInplace)) writes.push(...command.operands.filter((f) => f !== '-' && !/^[A-Za-z_]\w*=/.test(f)));
  const reason =
    command.refused ??
    (programs.some((p) => p.loads) ? '@load loads a native extension, code the guard cannot read' : null) ??
    (includes.some((f) => !isInplace(f)) ? 'running a file of -i, --include or @include is not allowed: the guard does not read it; give it with -f' : null) ??
    (programs.some((p) => p.unclear) ? 'a / after getline, length or $ is a division to some awks and a regex to others: put what it divides in parentheses' : null) ??
    (programs.some((p) => p.runs) ? "running a command (system(), a pipe to or from one, a function called by name with @) is not allowed: the guard cannot see what it runs; use the shell's own pipes" : null);
  return { reason, writes };
}

/** The files an awk command writes, from the programs in its arguments (scriptEffects reads those of -f). */
function awkWrites(args: string[]): string[] {
  const command = awkCommand(args);
  return awkEffects(command, command.programs).writes;
}

export { awkCommand, awkEffects, awkWrites, sedEffects, sedReadings };
