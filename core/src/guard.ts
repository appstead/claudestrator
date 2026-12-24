// The Bash guard. Commands are split into simple commands and tokenized, so words inside quotes,
// comments or heredoc bodies never trigger a rule, and `bash -c` / `$(…)` / `eval` / `find -exec` are checked inside.
// A command is recognised by its name whatever path it is called by (`/usr/bin/git`), after shell keywords
// (`if`, `then`, `do`, `{`, `!`) and wrappers that run their arguments (`timeout 60`, `nice -n 5`, `env -i`, `xargs`).
import * as os from 'os';
import * as path from 'path';
import type { Policy } from './types';
import { AI_CREDIT, checkGh, checkGit, checkGlab, gitEnvRefusal, gitProgram } from './guard-git';
import { allow, deny, lost } from './guard-verdict';
import type { Dir, Verdict } from './guard-verdict';
import { INPUT, KEYWORDS, TOO_MANY_BRACES, UNREADABLE, commandName, flagSet, optionValues, parseOptions, parseSimple, plainWords, resolveIn, simpleCommands, splitPrefixes, stripPrefixes, wordsOf } from './shell';
import { FIND_TESTS, globMatches, patternReaches, recursive, sparesGit } from './guard-fs';
import { CASELESS, LOCAL_INSTRUCTIONS, TEMP_DIRS, inGitMetadata, inside, localInstructions, outsideLabel, ownedBy, settingsWay, within } from './guard-paths';
import { VALUED, publishes, runs } from './guard-pkg';
import { awkCommand, awkEffects, sedEffects, sedReadings } from './guard-text';
import { COPY_VALUED, SHELLS, TAR_LONG, TAR_SHORT, tarArgs, targetDirectory, writeTargets } from './guard-writes';

/**
 * A simple command as the shell runs it: its words without the redirections, the files those write, and the text a
 * here-string feeds it (`bash <<< 'cmd'`), if any.
 */
interface Simple {
  words: string[];
  redirects: string[];
  herestring: string | null;
  /** The simple commands piped into this one, the first of the pipeline first: where xargs reads from. Empty: none the guard can see (a file, a here-string, a redirection). */
  producers: string[];
}

/** What the guard knows about the call: the policy, where it runs, and how to look at git and files. */
interface GuardContext {
  policy: Policy;
  cwd: string;
  workspace: string;
  home?: string | undefined;
  repoDirs?: string[] | undefined;
  /**
   * Where the command may write files (redirections, `tee`, `sed -i`, `cp`, `mv`, `touch`…), besides the temp folders.
   * Empty: a stage that changes nothing. Undefined: not checked (not an agent's stage).
   */
  writeRoots?: string[] | undefined;
  /** What a command never writes, inside the write roots too: Claudestrator's config and task state. */
  protect?: string[] | undefined;
  /**
   * What of the working tree runs outside the sandbox (`Engine.runsOutside`): the hooks folder git runs (husky's
   * `.husky/_`), Claude Code's settings (`.claude/`, `.mcp.json`). Never written, like git metadata.
   */
  runsOutside?: string[] | undefined;
  /** Those of `runsOutside` that are plugins' folders, to name them so. */
  pluginDirs?: readonly string[] | undefined;
  isRepoRoot(dir: string): Promise<boolean>;
  readFile(file: string): Promise<string | null>;
  /** The whole command line, as guardBash got it: what else in it may write a script a command of it reads. */
  line?: string | undefined;
}

/** Whether an agent's Bash command may run (its only caller is the tool policy, for an agent's session): or why not. */
async function guardBash(command: string, ctx: GuardContext): Promise<Verdict> {
  return guardIn({ command, ctx: { ...ctx, line: command }, start: ctx.cwd });
}

/** Commands that start a loop: a `cd` in one may run any number of times. */
const LOOPS = new Set(['for', 'while', 'until', 'select']);

/** In how many folders one command is judged, at most: each `cd` that may have failed can double them. */
const MAX_DIRS = 32;

/** The folders a command may run in, each once; past the limit the rest are one the guard does not know, where nothing relative is written. */
function folders(dirs: Iterable<Dir>): Dir[] {
  const all = [...new Set(dirs)];
  return all.length <= MAX_DIRS ? all : [...all.slice(0, MAX_DIRS), null];
}

interface GuardInArgs {
  command: string;
  ctx: GuardContext;
  start: Dir;
}

/**
 * A command line run from start. A `cd` (`pushd`, `popd`) moves only the commands that run once it succeeded, in its
 * shell (`cd x && …`): after `;`, `||`, a pipe or a subshell they may run where the shell was before (the cd failed or
 * ran elsewhere), so they are checked in every folder the shell may be in by then.
 */
async function guardIn({ command, ctx, start }: GuardInArgs): Promise<Verdict> {
  // A folder in CDPATH comes first: `CDPATH=~ cd Documents` is ~/Documents, not ./Documents.
  const cdpath = /(^|\W)CDPATH=/.test(command);
  let here: Dir[] = [start];
  let anywhere = here;
  let pushed: Dir[] = [];
  let loops = 0;
  const segments = simpleCommands(command);
  for (const [index, { text, and }] of segments.entries()) {
    const dirs = and ? here : anywhere;
    // What is piped in: the segments before it that pipe on, unless the command reads a file or a here-document instead.
    const producers: string[] = [];
    const { words, redirects, herestring, fedByRedirect } = parseSimple(text);
    for (let j = index - 1; j >= 0 && segments[j]!.piped && !fedByRedirect; j--) producers.unshift(segments[j]!.text);
    const simple: Simple = { words, redirects, herestring, producers };
    for (const w of simple.words) {
      if (LOOPS.has(w)) loops++;
      else if (w === 'done') loops = Math.max(0, loops - 1);
      else if (!KEYWORDS.has(w)) break;
    }
    for (const dir of dirs) {
      const verdict = await checkSimple({ simple, dir, ctx });
      if (!verdict.allow) return verdict;
    }
    // What moves this shell is its own builtin, by that very name: `/usr/bin/cd` and macOS's `CD` move nothing.
    const [cmd, ...args] = stripPrefixes(simple.words);
    let next = dirs;
    if (cmd === 'cd' || cmd === 'pushd') {
      let to = cdTarget(cmd, args);
      if (to !== null && cdpath && !/^(\/|~|\$|\.{1,2}(\/|$))/.test(to)) to = null;
      next = loops ? [null] : folders(dirs.map((d) => (to === null ? null : resolveIn({ dir: d, p: to, ctx }))));
      if (cmd === 'pushd') pushed = folders([...pushed, ...dirs]);
    } else if (cmd === 'popd') {
      // Back to where a pushd left from: any of them, as one that failed pushed nothing.
      next = loops || args.length || !pushed.length ? [null] : pushed;
    } else if (cmd === 'eval') {
      next = [null]; // a cd in it moves this shell
    }
    here = next;
    anywhere = folders([...anywhere, ...next]);
  }
  return allow;
}

/**
 * The folder `cd` or `pushd` goes to, as written; null for one the guard cannot follow: `cd -` and pushd's stack
 * (`+1`, `-2`), a variable or a substitution, `~-`, `~+` or `~user`, a pattern, zsh's `cd old new`.
 */
function cdTarget(cmd: string, args: string[]): string | null {
  const plain: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') {
      plain.push(...args.slice(i + 1));
      break;
    }
    if (cmd === 'cd' && /^-[LPe@qs]+$/.test(a)) continue;
    if (/^[-+]/.test(a)) return null;
    plain.push(a);
  }
  if (plain.length > 1) return null;
  // `pushd` alone swaps the top of its stack.
  const to = plain[0] ?? (cmd === 'cd' ? '~' : null);
  if (to === null || /\$(?!\{?HOME\}?(\/|$))|[`*?[]/.test(to) || /^~(?!\/|$)/.test(to)) return null;
  return to;
}

/** Commands besides the shells that run what they are given in this environment. */
const PASSES_ON = new Set(['eval', 'source', '.', 'find', 'tmux', 'nix-shell']);

/** The commands whose subcommands and options decide what the guard lets an agent do. */
const FED_CLIS = new Set(['git', 'gh', 'glab']);

/**
 * Whether what xargs or parallel read only fills arguments after a `--` past the subcommand (`xargs -I{} git log -- {}`):
 * there it is a path, never a subcommand or an option. Appended to the end (no replace string), it can be either.
 */
function inputAfterDashes(args: string[]): boolean {
  const dashes = args.indexOf('--');
  return dashes >= 1 && args.some((a) => a.includes(INPUT)) && args.every((a, i) => i > dashes || !a.includes(INPUT));
}

interface CheckSimpleArgs {
  simple: Simple;
  dir: Dir;
  ctx: GuardContext;
}

/** What a simple command does in dir: the files it writes or links, and what it runs. */
async function checkSimple({ simple, dir, ctx }: CheckSimpleArgs): Promise<Verdict> {
  // A brace list too long to expand stands for words the guard never sees: an option (`{,}…{-i,-i}`) as much as a path.
  if ([...simple.words, ...simple.redirects].some((w) => w.includes(TOO_MANY_BRACES))) return deny('a brace list too long to expand ({,}{,}…) is not allowed: the guard cannot see the words it becomes; write them out');
  if (simple.words[0] === UNREADABLE) return deny('the guard cannot tell where a quote or a here-document of this command line ends: close the quotes, end a here-document with its delimiter alone on a line, and keep << out of anything else');
  const split = splitPrefixes(simple.words);
  const [first, ...given] = split.argv;
  let args = given;
  // `env -iS 'cmd'` read wrongly would leave no command and pass as a bare redirection: what the guard cannot read is refused.
  if (split.blind) return deny(`${split.blind}: the guard cannot see the command this runs; write the option with its value (--option=value), put the command after --, or run it without the wrapper`);
  // A redirection with no command (`> f`, what `x &> f` was split into before) still writes its file.
  if (!first) return gitEnvRefusal({ cmd: '', runsGit: true, env: split.env, args }) ?? checkWrites({ targets: simple.redirects, cmd: 'a redirection', dir, ctx });
  // One word that is a whole command (`watch "git push"`): the shell splits it again. A path with spaces in its
  // folders (`"/Users/A B/bin/git"`) is still the command its name says.
  if (/\s/.test(path.basename(first))) {
    const writes = checkWrites({ targets: simple.redirects, cmd: 'a redirection', dir, ctx });
    return writes.allow ? guardIn({ command: split.argv.join(' '), ctx, start: dir }) : writes;
  }
  // A command named by what only the shell knows (`$CMD`, `$(which git)`, a pattern) cannot be checked.
  if (first !== '[' && first !== '[[' && /[$`*?[\]{}]/.test(first)) return deny(`${first} is not a command the guard can read: spell out its name`);
  let cmd = commandName(first);
  const program = gitProgram(cmd);
  if (program !== null) [cmd, args] = ['git', [program, ...args]];
  const env = gitEnvRefusal({ cmd, runsGit: cmd === 'git' || PASSES_ON.has(cmd) || SHELLS.has(cmd) || runs(cmd, args) !== null, env: split.env, args });
  if (env) return env;
  if (split.fed && FED_CLIS.has(cmd) && !inputAfterDashes(args)) return deny(`${cmd} with arguments xargs or parallel read from input is not allowed: the guard cannot see them, and they can be a subcommand or an option; name them, or put the input after -- (xargs -I{} ${cmd} … -- {})`);
  // xargs and parallel add what they read from input to the command: a recursive delete of paths nobody sees.
  if (split.fed && cmd === 'rm' && recursive(args)) return deny('rm -r of paths xargs or parallel read from input is not allowed: the guard cannot see them; name them, or use find … -exec rm -r {} +');
  if (split.fed && ctx.writeRoots && fedWriter(cmd, args)) return deny(`${cmd} of paths xargs or parallel read from input is not allowed: the guard cannot see them; name them, or use find … -exec ${cmd} … {} +`);
  // What they feed to a command that deletes, edits or changes the files it is given (`xargs rm -f`, `xargs sed -i`,
  // `xargs chmod`): those stay allowed while what they read can only be names inside what this stage writes.
  if (split.fed && ctx.writeRoots && !args.some((a) => a.includes(INPUT)) && (await writesInput({ cmd, args: [...args, INPUT], dir, ctx }))) {
    const escapes = split.fromFile ? 'they are read from a file' : await feedEscapes({ producers: simple.producers, dir, ctx });
    if (escapes) return deny(`${cmd} of paths xargs or parallel read from input is not allowed: ${escapes}; name the paths, or pipe in ls, find, grep -l or git ls-files over folders this stage writes`);
  }
  const scripts = await scriptEffects({ cmd, args, dir, ctx });
  if (scripts.reason) return deny(scripts.reason);
  const writes = checkWrites({ targets: [...simple.redirects, ...writeTargets(cmd, args), ...scripts.writes], cmd, dir, ctx });
  if (!writes.allow) return writes;
  const links = checkLinks({ cmd, args, dir, ctx });
  if (!links.allow) return links;
  return checkCommand({ cmd, args, herestring: simple.herestring, dir, ctx });
}

interface WritesInputArgs {
  cmd: string;
  args: string[];
  dir: Dir;
  ctx: GuardContext;
}

/**
 * Whether a command writes the paths xargs, parallel or `find -exec` fill in ($INPUT in args): by what its arguments
 * say (`sed -i`), or by a script it reads (`gawk -f p.awk` whose p.awk includes inplace).
 */
async function writesInput({ cmd, args, dir, ctx }: WritesInputArgs): Promise<boolean> {
  return writeTargets(cmd, args).includes(INPUT) || (await scriptEffects({ cmd, args, dir, ctx })).writes.includes(INPUT);
}

/** Commands that create or overwrite every path they are given (a delete from input stays allowed, as xargs rm -f is the usual cleanup): with the paths xargs or parallel add from input they write any file. */
const FED_WRITERS = new Set(['touch', 'tee', 'truncate', 'mkdir', 'shred', 'sponge', 'mv', 'cp', 'ln', 'install', 'zip', 'split', 'xxd']);

/** Whether xargs or parallel add paths to a write by `cmd` (not with a replace string, nor `-t DIR`: those they only read). */
function fedWriter(cmd: string, args: string[]): boolean {
  if (!FED_WRITERS.has(cmd) || args.some((a) => a.includes(INPUT))) return false;
  if (cmd === 'cp' || cmd === 'mv' || cmd === 'ln' || cmd === 'install') return targetDirectory(args) === undefined;
  return true;
}

/** The options of `ls` that take a value, so that the value is not taken for a folder. */
const LS_VALUED = ['-w', '-I', '-T', '--width', '--ignore', '--hide', '--sort', '--format', '--time', '--time-style', '--block-size', '--tabsize', '--indicator-style', '--quoting-style'];

/** The options of grep that take a value. */
const GREP_VALUED = 'efmABCdD';
const GREP_LONG = ['--regexp', '--file', '--max-count', '--after-context', '--before-context', '--context', '--include', '--exclude', '--exclude-dir', '--exclude-from', '--directories', '--devices', '--label', '--binary-files'];

/** Whether a `find` has a test or an action that prints something other than the paths it finds (or runs a command). */
const FIND_PRINTS_MORE = new Set(['-printf', '-fprintf', '-fprint', '-fprint0', '-ls', '-fls', '-exec', '-execdir', '-ok', '-okdir']);

/** The paths a `find` starts from: the words before its first test, past the options that precede them (`-L`, `-H`, `-P`, `-Ddebug`, `-O3`). */
function findRoots(args: string[]): string[] {
  let from = 0;
  while (from < args.length) {
    const a = args[from]!;
    if (a === '-H' || a === '-L' || a === '-P' || /^-O\d$/.test(a)) from++;
    else if (a === '-D') from += 2;
    else break;
  }
  const rest = args.slice(from);
  const firstTest = rest.findIndex((a) => a.startsWith('-') || a === '!' || a === '(');
  const listed = (firstTest === -1 ? rest : rest.slice(0, firstTest)).filter(Boolean);
  return listed.length ? listed : ['.'];
}

interface ListsOutsideArgs {
  cmd: string;
  args: string[];
  dir: Dir;
  ctx: GuardContext;
}

/**
 * Why what a command prints could name paths outside the folders this stage writes; null for a command that lists only
 * inside them: `ls`, `find`, `grep -l` or `git ls-files` over folders it writes.
 */
async function listsOutside({ cmd, args, dir, ctx }: ListsOutsideArgs): Promise<string | null> {
  const flags = flagSet(args);
  const inRoots = (operands: string[]): string | null => {
    const verdict = checkWrites({ targets: operands, cmd: `${cmd} lists`, dir, ctx });
    return verdict.allow ? null : verdict.reason;
  };
  const reachesGit = async (root: string): Promise<boolean> => !(await checkRm({ args: ['-r', '--', resolveIn({ dir, p: root, ctx })!], dir, ctx })).allow;
  switch (cmd) {
    case 'ls':
      // -a lists `.` and `..`, a long listing prints where a link leads.
      if (['-a', '-A', '--all', '--almost-all', '-l', '-g', '-o', '-n'].some((f) => flags.has(f)) || args.some((a) => /^--format=(long|verbose)$/.test(a))) return 'ls -a and its long formats list names and link targets the guard cannot place';
      return inRoots(plainWords(args, LS_VALUED));
    case 'find': {
      const found = args.find((a) => FIND_PRINTS_MORE.has(a));
      if (found) return `find ${found} prints more than paths`;
      if (args.includes('-files0-from')) return 'find -files0-from searches the folders a file names, which the guard cannot see';
      for (const root of findRoots(args)) {
        const outside = inRoots([root]);
        if (outside) return outside;
        if ((await reachesGit(root)) && !sparesGit(args, root)) return `find ${root} would list .git: match by -name (not .git, config, HEAD…), or run it from a folder inside the repository`;
      }
      return null;
    }
    case 'grep':
    case 'egrep':
    case 'fgrep': {
      if (!['-l', '-L', '--files-with-matches', '--files-without-match'].some((f) => flags.has(f))) return 'grep prints the lines it finds unless it is given -l';
      const p = parseOptions({ args, short: GREP_VALUED, long: GREP_LONG });
      const operands = p.values('-e', '--regexp', '-f', '--file').length ? p.plain : p.plain.slice(1);
      const search = ['-r', '-R', '--recursive'].some((f) => flags.has(f)) || p.values('-d', '--directories').includes('recurse');
      const roots = search && !operands.length ? ['.'] : operands;
      const outside = inRoots(roots);
      if (outside) return outside;
      // A search through the repository's root reaches .git, unless it leaves it out.
      for (const root of search ? roots : []) {
        if ((await reachesGit(root)) && !p.values('--exclude-dir').includes('.git')) return `grep -r ${root} would list files in .git: add --exclude-dir=.git, or search a folder inside the repository`;
      }
      return null;
    }
    case 'git':
      return args[0] === 'ls-files' ? inRoots(plainWords(args.slice(1), ['-x', '--exclude', '-X', '--exclude-from', '--exclude-per-directory', '--with-tree', '--format', '--abbrev'])) : 'git lists paths the guard cannot place unless it is `git ls-files`';
    default:
      return `${cmd} prints what the guard cannot place`;
  }
}

/** The long options of sort, uniq, head, tail and tac that change how lines are ordered, counted or cut: none names a file or a program (`--files0-from`, `--output`, `--compress-program`, `--temporary-directory`). */
const FILTER_LONG = new Set(['--reverse', '--unique', '--numeric-sort', '--ignore-case', '--version-sort', '--stable', '--human-numeric-sort', '--general-numeric-sort', '--month-sort', '--random-sort', '--ignore-leading-blanks', '--dictionary-order', '--ignore-nonprinting', '--zero-terminated', '--count', '--repeated', '--unique', '--lines', '--bytes', '--key', '--field-separator', '--skip-fields', '--skip-chars', '--check-chars', '--separator', '--quiet', '--silent']);

/** An option of a filter that only passes lines on: a short cluster without `o` (output file) or `m` (merge files), or a long option from the list. */
function passesOnOption(a: string): boolean {
  if (a.startsWith('--')) return FILTER_LONG.has(a.split('=')[0]!);
  return /^-[A-Za-z0-9,.]+$/.test(a) && !/[om]/.test(a.replace(/^-k[\d,.A-Za-z]*/, ''));
}

/** The options of each filter that take the next word as their value (a count, a key, a separator), not a file. */
const FILTER_VALUED: Record<string, string[]> = {
  sort: ['-k', '-t', '--key', '--field-separator'],
  uniq: ['-f', '-s', '-w', '--skip-fields', '--skip-chars', '--check-chars'],
  head: ['-n', '-c', '--lines', '--bytes'],
  tail: ['-n', '-c', '--lines', '--bytes'],
  tac: ['-s', '--separator'],
};

/** A value of a filter's option: a count, a key, a field list, or one character (`-t /`): never a path. */
const FILTER_VALUE = /^(?:.|[\w.,+-]+)$/s;

/** Whether the arguments of a filter are options only (`-n 5`, `-k 1,2`, `-t :`, `-t/`): a plain word elsewhere is a file it reads (`sort 5`). */
function filterOptionsOnly(cmd: string, args: string[]): boolean {
  const valued = FILTER_VALUED[cmd] ?? [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const attached = valued.find((v) => !v.startsWith('--') && a.startsWith(v) && a.length > v.length);
    if (valued.includes(a)) {
      if (!FILTER_VALUE.test(args[++i] ?? '')) return false;
    } else if (attached !== undefined) {
      if (!FILTER_VALUE.test(a.slice(attached.length))) return false;
    } else if (!passesOnOption(a)) return false;
  }
  return true;
}

/** Whether a command only passes on the lines it reads (not from files it is given): `sort`, `uniq`, `head`, `tail`, `tac`, and a `grep` with a pattern and nothing to search. */
function passesOn(cmd: string, args: string[]): boolean {
  if (Object.hasOwn(FILTER_VALUED, cmd)) return filterOptionsOnly(cmd, args);
  if (!/^e?f?grep$/.test(cmd)) return false;
  const flags = flagSet(args);
  if (['-r', '-R', '--recursive', '-f', '--file'].some((f) => flags.has(f)) || args.some((a) => /^(-f|--file|-d|--directories)/.test(a))) return false;
  const p = parseOptions({ args, short: GREP_VALUED, long: GREP_LONG });
  return p.plain.length <= (p.values('-e', '--regexp').length ? 0 : 1);
}

interface FeedEscapesArgs {
  producers: string[];
  dir: Dir;
  ctx: GuardContext;
}

/**
 * Why the paths a pipe feeds to xargs or parallel may lie outside what this stage writes: they come from a file, from
 * a command that can say anything (`echo /home/u/x`, `cat list`), or from one that lists folders this stage does not
 * write. Null: the pipe starts with one that lists inside them, and anything between only passes lines on.
 */
async function feedEscapes({ producers, dir, ctx }: FeedEscapesArgs): Promise<string | null> {
  if (!producers.length) return 'they are read from a file, a here-string or a terminal the guard cannot see';
  // Names print relative to where the command runs, as xargs resolves them.
  const here = checkWrites({ targets: ['.'], cmd: 'xargs', dir, ctx });
  if (!here.allow) return here.reason;
  for (const [index, text] of producers.entries()) {
    const [first, ...args] = splitPrefixes(parseSimple(text).words).argv;
    if (first === undefined) return 'one of the commands piped in cannot be read';
    const cmd = commandName(first);
    // The first has nothing to pass on: it must list.
    if (index > 0 && passesOn(cmd, args)) continue;
    const outside = await listsOutside({ cmd, args, dir, ctx });
    if (outside) return outside;
  }
  return null;
}

const WRITTEN_ON_THE_LINE = 'the command line names the file elsewhere too, which may write it after the guard read it: write the script in a command of its own';

interface NamedElsewhereArgs {
  file: string;
  args: string[];
  dir: Dir;
  ctx: GuardContext;
}

/** Commands after which the folder a relative path is read from is not the one the guard knows. */
const MOVES = new Set(['cd', 'pushd', 'popd']);

/**
 * Whether something else on the command line may write a script file before the command that reads it runs
 * (`printf … > s.sed; sed -f s.sed`): the guard reads the file first. A word or a redirection that names it as the
 * shell will (`"s"".sed"`, `s.se[d]`), more often than the command itself does, or a write to the folder it is in
 * (`cp -r x/. .`, `tar xf x.tar`). What writes it without naming it or its folder (a program, `git checkout`) stays
 * unseen, as a script written and run in one line (`bash x.sh`) does.
 */
function namedElsewhere({ file, args, dir, ctx }: NamedElsewhereArgs): boolean {
  const name = path.basename(file);
  if (name === '' || ctx.line === undefined) return false;
  const names = (word: string): boolean => {
    const base = path.basename(word);
    return base === name || (/[*?[]/.test(base) && globMatches({ pattern: base, name, caseless: CASELESS }));
  };
  const segments = simpleCommands(ctx.line).map(({ text }) => parseSimple(text));
  if (segments.flatMap((s) => [...s.words, ...s.redirects]).filter(names).length > args.filter(names).length) return true;
  const script = resolveIn({ dir, p: file, ctx });
  const calls = segments.map((s) => ({ argv: stripPrefixes(s.words), redirects: s.redirects }));
  // After a cd a relative path is read from a folder the guard does not know here: only one that is a folder counts.
  const moved = calls.some(({ argv }) => MOVES.has(commandName(argv[0] ?? '')));
  const writesIt = (target: string): boolean => {
    // tar and unzip write anything in a folder, which the guard writes as `folder/x`.
    const into = path.basename(target) === 'x' ? path.dirname(target) : target;
    if (moved && !path.isAbsolute(into) && !into.startsWith('~')) return into !== target || into === '.' || into === '..' || into.endsWith('/');
    const abs = resolveIn({ dir, p: into, ctx });
    return script === null || abs === null || inside(script, abs);
  };
  return calls.some(({ argv: [first, ...rest], redirects }) => [...redirects, ...(first === undefined ? [] : writeTargets(commandName(first), rest))].some(writesIt));
}

interface ScriptEffectsArgs {
  cmd: string;
  args: string[];
  dir: Dir;
  ctx: GuardContext;
}

/**
 * What a command runs or writes that is not in its arguments' paths: a script file it reads (`sed -f`, `awk -f`), a
 * program of its own (`awk system()`, sed's `e`), a command it is given (`split --filter`), the commands sqlite3 reads on
 * its input. A script the guard cannot read is refused. Only for a stage that is held to its folders.
 */
async function scriptEffects({ cmd, args, dir, ctx }: ScriptEffectsArgs): Promise<{ reason: string | null; writes: string[] }> {
  const nothing = { reason: null, writes: [] };
  if (!ctx.writeRoots) return nothing;
  const readable = async (file: string): Promise<string | null> => {
    if (file === '-' || /\$(?!\{?HOME\}?(\/|$))|`/.test(file)) return null;
    const abs = resolveIn({ dir, p: file, ctx });
    // A device or a process's file (`/dev/stdin`, `<(…)` as /dev/fd/63) is what the command reads, not the guard.
    return abs === null || /^\/(dev|proc)(\/|$)/.test(abs) ? null : ctx.readFile(abs);
  };
  switch (cmd) {
    case 'sed': {
      const readings = sedReadings(args);
      const scripts = [...new Set(readings.flatMap((r) => r.scripts))];
      const writes: string[] = [];
      for (const file of new Set(readings.flatMap((r) => r.scriptFiles))) {
        if (namedElsewhere({ file, args, dir, ctx })) return { reason: `sed -f ${file}: ${WRITTEN_ON_THE_LINE}`, writes };
        const text = await readable(file);
        if (text === null) return { reason: `sed -f ${file}: the guard cannot read the script; give its commands with -e`, writes };
        scripts.push(text);
        writes.push(...sedEffects(text).writes);
      }
      return { reason: scripts.some((script) => sedEffects(script).runs) ? 'sed running a command (the e command, the e flag of s///) is not allowed: the guard cannot see what it runs' : null, writes };
    }
    case 'awk':
    case 'gawk':
    case 'mawk':
    case 'nawk':
    case 'original-awk':
    case 'bwk-awk':
    case 'goawk': {
      const command = awkCommand(args);
      const texts = [...command.programs];
      for (const file of command.files) {
        if (namedElsewhere({ file, args, dir, ctx })) return { reason: `${cmd} -f ${file}: ${WRITTEN_ON_THE_LINE}`, writes: [] };
        const text = await readable(file);
        if (text === null) return { reason: `${cmd} -f ${file}: the guard cannot read the program; give it as an argument`, writes: [] };
        texts.push(text);
      }
      const { reason, writes } = awkEffects(command, texts);
      return { reason: reason === null ? null : `${cmd} ${reason}`, writes };
    }
    case 'split':
      // `--filter` runs a shell command on each chunk.
      for (const filter of optionValues(args, ['--filter'])) {
        const verdict = await guardIn({ command: filter, ctx, start: dir });
        if (!verdict.allow) return { reason: `split --filter: ${verdict.reason}`, writes: [] };
      }
      return nothing;
    case 'sqlite3': {
      if (args.some((a) => ['-version', '--version', '-help', '--help'].includes(a))) return nothing;
      if (args.includes('-init')) return { reason: 'sqlite3 -init runs the commands of a file the guard does not read', writes: [] };
      const [, ...sql] = plainWords(args, ['-cmd', '-init', '-separator', '-newline', '-nullvalue', '-vfs', '-mmap', '-nonce', '-A']);
      // Without SQL in the arguments it reads commands from its input (`<<EOF .output /path`, `.shell`, `.read`).
      if (!sql.length) return { reason: 'sqlite3 reading its commands from its input is not allowed: pass the SQL as an argument', writes: [] };
      return { reason: [...sql, ...optionValues(args, ['-cmd'])].some((t) => /(?:^|[;\n])\s*\.(?:shell|system)\b/i.test(t)) ? 'sqlite3 .shell and .system run commands the guard cannot see' : null, writes: [] };
    }
    default:
      return nothing;
  }
}

interface CheckWritesArgs {
  targets: string[];
  cmd: string;
  dir: Dir;
  ctx: GuardContext;
}

/** What a command never writes or links to wherever its stage works. */
const notWritten = (ctx: GuardContext): string[] => [...(ctx.runsOutside || []), ...(ctx.protect || [])];

/** An agent writes only where its stage works (or a temp folder), and never into git metadata. */
function checkWrites({ targets, cmd, dir, ctx }: CheckWritesArgs): Verdict {
  if (!ctx.writeRoots || !targets.length) return allow;
  const roots = ctx.writeRoots.map((r) => path.resolve(r));
  for (const t of targets) {
    if (/^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/.test(t)) continue;
    if (/\$(?!\{?HOME\}?(\/|$))|`/.test(t)) return deny(`${cmd} writes to ${t}: spell out the path instead of a variable`);
    if (/^~(?!\/|$)/.test(t)) return deny(`${cmd} writes to ${t}: spell out the path instead of ${t.split('/')[0]}`);
    const abs = resolveIn({ dir, p: t, ctx });
    if (abs === null) return lost(`${cmd} writes ${t}`);
    for (const written of [abs, ...patternReaches(abs, notWritten(ctx))]) {
      if (localInstructions(written)) return deny(`${cmd} writes ${written}: ${LOCAL_INSTRUCTIONS}`);
      const owned = ownedBy(written, ctx);
      if (owned) return deny(`${cmd} would write into ${owned} (${written}); Claudestrator owns git${settingsWay(written, ctx)}`);
      if ((ctx.protect || []).some((p) => inside(written, path.resolve(p)))) return deny(`${cmd} writes ${written}: Claudestrator's config and task state are not an agent's to change`);
    }
    if (TEMP_DIRS().some((tmp) => within(abs, tmp))) continue;
    if (roots.some((root) => within(abs, root))) continue;
    return deny(roots.length ? `${cmd} writes ${abs}, outside ${roots.join(', ')}: this stage works only there` : `${cmd} writes ${abs}: this stage does not change files (a temp folder is fine)`);
  }
  return allow;
}

/** What `ln`, `link` and `cp -l`/`cp -s` make links to, where the link goes (undefined: here), and whether it is a symlink. */
function linkedTo(cmd: string, args: string[]): { sources: string[]; at: string | undefined; symbolic: boolean } | null {
  const flags = flagSet(args);
  if (cmd !== 'ln' && cmd !== 'link' && !(cmd === 'cp' && ['-l', '--link', '-s', '--symbolic-link'].some((f) => flags.has(f)))) return null;
  const symbolic = cmd !== 'link' && ['-s', '--symbolic', '--symbolic-link'].some((f) => flags.has(f));
  const plain = plainWords(args, COPY_VALUED.ln!);
  const into = targetDirectory(args);
  if (into !== undefined || plain.length === 1) return { sources: plain, at: into, symbolic };
  return { sources: plain.slice(0, -1), at: plain[plain.length - 1], symbolic };
}

interface CheckLinksArgs {
  cmd: string;
  args: string[];
  dir: Dir;
  ctx: GuardContext;
}

/**
 * An agent links to nothing it may not write: Write and Edit run outside the sandbox, so a write through a link to
 * `.git/config` or Claudestrator's config would land there. Nor to a folder that holds the repository (`ln -s .. up`)
 * or to anything outside where the stage writes (`ln -s ~ h`): a write or an `rm -r h/` through it lands there.
 */
function checkLinks({ cmd, args, dir, ctx }: CheckLinksArgs): Verdict {
  const link = ctx.writeRoots && linkedTo(cmd, args);
  if (!link || !ctx.writeRoots) return allow;
  const at = link.at === undefined ? dir : resolveIn({ dir, p: link.at, ctx });
  if (at === null) return lost(`${cmd} makes a link`);
  const roots = ctx.writeRoots.map((r) => path.resolve(r));
  const kept = notWritten(ctx).map((p) => path.resolve(p));
  for (const s of link.sources) {
    if (/\$(?!\{?HOME\}?(\/|$))|`/.test(s)) return deny(`${cmd} links to ${s}: spell out the path instead of a variable`);
    // A symlink's target counts from where the link is (`ln -s ../.git/config src/cfg`), a hard link's from here.
    const here = resolveIn({ dir, p: s, ctx });
    if (here === null) return lost(`${cmd} links to ${s}`);
    const fromLink = [resolveIn({ dir: at, p: s, ctx })!, resolveIn({ dir: path.dirname(at), p: s, ctx })!];
    for (const abs of [here, ...fromLink].flatMap((p) => [p, ...patternReaches(p, kept)])) {
      if (localInstructions(abs)) return deny(`${cmd} would link to ${abs}: ${LOCAL_INSTRUCTIONS}`);
      const owned = ownedBy(abs, ctx);
      if (owned) return deny(`${cmd} would link to ${owned} (${s}): a write through the link would change it, and Claudestrator owns git`);
      if ((ctx.protect || []).some((p) => inside(abs, path.resolve(p)))) return deny(`${cmd} would link to ${abs}: Claudestrator's config and task state are not an agent's to change`);
    }
    // Where the link really leads: from the folder it is made in (or, made in a folder, from that folder).
    const leads = !link.symbolic ? [here] : link.at === undefined ? [resolveIn({ dir: at, p: s, ctx })!] : fromLink;
    for (const abs of leads) {
      if (roots.some((r) => inside(r, abs)) || kept.some((p) => inside(p, abs))) return deny(`${cmd} would link to ${abs}, which holds the repository or what runs outside the sandbox: a write through the link would land there`);
      if (!roots.some((r) => within(abs, r)) && !TEMP_DIRS().some((t) => within(abs, t))) return deny(`${cmd} would link to ${abs}, outside ${roots.join(', ') || 'what this stage writes'}: a write or an rm -r through the link would land there`);
    }
  }
  return allow;
}

/** A path a shell or `source` reads its commands from that is its input: stdin, a pipe, a process substitution. */
const FROM_INPUT = /^(-|\/dev\/stdin|\/dev\/fd\/\d+|\/proc\/self\/fd\/\d+)$/;

/**
 * The command lines a shell is given in its arguments: with `-c`, also combined with other flags (`-lc`, `-ec`), the
 * next word that is no option (`-c -e 'cmd'`, `-c -- 'cmd'`). One that may be the value of the option before it (`-c -o
 * pipefail 'cmd'`) counts, and so does the word after it. fish also has `--command` and `--init-command` (`-C`).
 */
function shellLines(cmd: string, args: string[]): string[] {
  const lines = cmd === 'fish' ? optionValues(args, ['--command', '--init-command', '-C']) : [];
  const c = args.findIndex((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a));
  if (c === -1) return lines;
  for (let i = c + 1; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--' || a === '-') return [...lines, args[i + 1] ?? ''];
    if (/^[-+]/.test(a)) continue;
    lines.push(a);
    if (!/^(--.*|[-+][A-Za-z]*[oO][A-Za-z]*)$/.test(args[i - 1]!)) break;
  }
  return lines;
}

/** Commands that run another command the guard does not follow. */
const UNFOLLOWED = new Set(['chpst', 'start-stop-daemon', 'run-parts', 'chroot', 'softlimit', 'setuidgid', 'envuidgid', 'envdir', 'pgrphack', 'setlock', 'su', 'runuser', 'nsenter', 'unshare', 'systemd-run']);

/** A command to judge in dir: its name, its arguments, and the here-string it reads, if any. */
interface CheckCommandArgs {
  cmd: string;
  args: string[];
  herestring: string | null;
  dir: Dir;
  ctx: GuardContext;
}

async function checkCommand({ cmd, args, herestring, dir, ctx }: CheckCommandArgs): Promise<Verdict> {
  const inner = (script: string): Promise<Verdict> => guardIn({ command: script, ctx, start: dir });
  // What a shell or `source` reads on its input the guard never sees (`| bash`, `bash <<EOF`, `source <(…)`), except a
  // here-string, which it reads as the shell would: commands go with -c, in a here-string, or in a file.
  const fromInput = (): Promise<Verdict> => (herestring !== null ? inner(herestring) : Promise.resolve(deny(`${cmd} reading commands from its input is not allowed: pass them with -c, or write them to a script file`)));
  const unreadable = (file: string): boolean => /\$(?!\{?HOME\}?(\/|$))|`/.test(file);
  if (SHELLS.has(cmd)) {
    const lines = shellLines(cmd, args);
    for (const line of lines) {
      const verdict = await inner(line);
      if (!verdict.allow) return verdict;
    }
    if (lines.length) return allow;
    const file = args.find((a) => !a.startsWith('-') && !a.startsWith('+'));
    if (args.some((a) => a === '--version' || a === '--help')) return allow;
    if (!file || args.includes('-s') || FROM_INPUT.test(file)) return fromInput();
    if (unreadable(file)) return deny(`${cmd} ${file}: spell out the script's path`);
    return allow;
  }
  if (cmd === 'source' || cmd === '.') {
    const [file] = args;
    if (file === undefined) return allow;
    if (FROM_INPUT.test(file)) return fromInput();
    if (unreadable(file)) return deny(`${cmd} ${file}: spell out the script's path`);
    return allow;
  }
  if (cmd === 'eval') return inner(args.join(' '));
  // `trap 'cmd' EXIT` runs cmd later in this shell, `alias x='cmd'` when x is typed; `trap - INT` and `trap -p` run none.
  if (cmd === 'trap') {
    const rest = args[0] === '--' ? args.slice(1) : args;
    return rest.length >= 2 && !rest[0]!.startsWith('-') ? inner(rest[0]!) : allow;
  }
  if (cmd === 'alias') {
    for (const a of args) {
      const value = a.match(/^[^=\s]+=(.*)$/s)?.[1];
      const verdict = value === undefined ? allow : await inner(value);
      if (!verdict.allow) return verdict;
    }
    return allow;
  }
  if (cmd === 'tmux') return checkTmux({ args, dir, ctx });
  // `nix-shell -p git --run 'git push'`: a command line for a shell.
  if (cmd === 'nix-shell') {
    for (const script of optionValues(args, ['--run', '--command'])) {
      const verdict = await inner(script);
      if (!verdict.allow) return verdict;
    }
  }
  if (cmd === 'tar' || cmd === 'bsdtar') {
    // Programs tar runs: on each file, to compress, at a checkpoint, between volumes, to reach a remote tape.
    const p = parseOptions({ args: tarArgs(args), short: TAR_SHORT, long: TAR_LONG });
    const scripts = [...p.values('--to-command', '-I', '--use-compress-program', '-F', '--info-script', '--new-volume-script', '--rsh-command', '--rmt-command'), ...p.values('--checkpoint-action').filter((v) => v.startsWith('exec=')).map((v) => v.slice(5))];
    for (const script of scripts) {
      const verdict = await inner(script);
      if (!verdict.allow) return verdict;
    }
  }
  // They run a command the guard does not follow: as another user or root (chpst, the daemontools ones, chroot, su,
  // runuser), in other namespaces (nsenter, unshare), as a daemon or a unit (start-stop-daemon, systemd-run), each script
  // of a folder (run-parts); busybox --install links its applets into a folder.
  if (UNFOLLOWED.has(cmd) && !(cmd === 'run-parts' && args.some((a) => a === '--test' || a === '--list'))) return deny(`agents do not run ${cmd}: it runs commands the guard does not see`);
  if (cmd === '--install') return deny('busybox --install writes links to its applets into a folder: not for agents');
  // They run commands later, outside any check.
  if (['at', 'batch', 'crontab'].includes(cmd) && !args.includes('-l')) return deny(`agents do not schedule commands (${cmd}): they would run later, unchecked`);
  if (cmd === 'find') return checkFind({ args, dir, ctx });
  if (cmd === 'git') return checkGit({ all: args, cwd: dir, ctx, writes: ({ targets, cmd: name, dir: where }) => checkWrites({ targets, cmd: name, dir: where, ctx }) });
  if (cmd === 'gh') return checkGh(args);
  if (cmd === 'glab') return checkGlab(args);
  if (cmd === 'rm') return checkRm({ args, dir, ctx });
  // `npm@10`, `yarn@4` (through corepack or npx) are npm and yarn.
  const tool = cmd.replace(/(?<=.)@.*$/, '');
  if (drivesClaudestrator(tool, args)) return deny('agents do not drive Claudestrator (claudestrator): starting, answering and stopping tasks is for the person it works for');
  const run = runs(tool, args);
  if (run) {
    const verdict = await checkSimple({ simple: { words: run, redirects: [], herestring, producers: [] }, dir, ctx });
    if (!verdict.allow) return verdict;
  }
  if (publishes(tool, args)) return deny(`${cmd} ${plainWords(args, VALUED[tool] ?? []).slice(0, 2).join(' ')} publishes a package or an image, or changes one in its registry; releases are for humans`);
  // The keychain holds gh's token and Claude Code's own; the sandbox does not close it. `security` reads it with any
  // option first (-q) or from stdin (-i), and git's credential helpers print what it holds for a host.
  if (cmd === 'security') return deny('agents do not use the keychain (security)');
  if (cmd.startsWith('git-credential')) return deny(`agents do not run ${cmd}: it prints stored credentials`);
  return allow;
}

/**
 * Whether a command is Claudestrator's command line: by its name (also through npx or `npm exec`, which the guard
 * unwraps), or its script run by Node (`node ~/.vscode/extensions/…/dist/vscode/daemon/cli.js`).
 */
function drivesClaudestrator(tool: string, args: string[]): boolean {
  if (/^claudestrator(\.cmd|\.exe)?$/i.test(tool)) return true;
  if (!/^(node|nodejs|bun|deno)[\d.]*(\.exe)?$/i.test(tool)) return false;
  return args.some((a) => !a.startsWith('-') && /claudestrator/i.test(a) && /[\\/]cli\.(c?js|mjs)$/i.test(a));
}

/** tmux commands that run the shell command given after their options. */
const TMUX_RUNS = new Set(['new-session', 'new', 'new-window', 'neww', 'split-window', 'splitw', 'respawn-pane', 'respawnp', 'respawn-window', 'respawnw', 'run-shell', 'run', 'display-popup', 'popup', 'pipe-pane', 'pipep', 'if-shell', 'if']);
/** Options of those that take a value (`-d`, `-h` and `-b` do not in `new -d` and `splitw -h`, the common ones). */
const TMUX_VALUED = ['-c', '-e', '-F', '-n', '-s', '-t', '-x', '-y', '-f', '-l', '-p', '-S', '-T', '-w', '-L'];

interface CheckTmuxArgs {
  args: string[];
  dir: Dir;
  ctx: GuardContext;
}

/** tmux runs a shell command in a new session or pane, or types one (`send-keys`): the guard checks the first, refuses the second. */
async function checkTmux({ args, dir, ctx }: CheckTmuxArgs): Promise<Verdict> {
  let i = 0;
  for (; i < args.length && args[i]!.startsWith('-'); i++) {
    if (args[i] === '-c') return guardIn({ command: args[i + 1] ?? '', ctx, start: dir }); // tmux -c runs a shell command
    if (['-L', '-S', '-f', '-T'].includes(args[i]!)) i++;
  }
  // Commands are separated by `;` words (`tmux new -d \; send-keys …`).
  const commands: string[][] = [[]];
  for (const a of args.slice(i)) {
    if (a === ';') commands.push([]);
    else commands[commands.length - 1]!.push(a);
  }
  for (const [name, ...rest] of commands) {
    if (['send-keys', 'send', 'source-file', 'source', 'command-prompt', 'confirm-before'].includes(name ?? '')) return deny(`tmux ${name} types or runs tmux commands the guard cannot read`);
    if (name === undefined || !TMUX_RUNS.has(name)) continue;
    const words = plainWords(rest, TMUX_VALUED);
    const verdict = await guardIn({ command: name === 'if-shell' || name === 'if' ? (words[0] ?? '') : words.join(' '), ctx, start: dir });
    if (!verdict.allow) return verdict;
    // if-shell's other words are tmux commands.
    for (const w of name === 'if-shell' || name === 'if' ? words.slice(1) : []) {
      const nested = await checkTmux({ args: wordsOf(w), dir, ctx });
      if (!nested.allow) return nested;
    }
  }
  return allow;
}

interface CheckFindArgs {
  args: string[];
  dir: Dir;
  ctx: GuardContext;
}

/**
 * `find … -exec cmd {} ;` runs cmd; `find … -delete` and `find … -exec rm -r {} +` are recursive deletes of what it
 * searches.
 */
async function checkFind({ args, dir, ctx }: CheckFindArgs): Promise<Verdict> {
  // `-fprint FILE`, `-fprint0 FILE`, `-fprintf FILE FORMAT` and `-fls FILE` write the file.
  for (const [i, a] of args.entries()) {
    if (!['-fprint', '-fprint0', '-fprintf', '-fls'].includes(a) || args[i + 1] === undefined) continue;
    const verdict = checkWrites({ targets: [args[i + 1]!], cmd: `find ${a}`, dir, ctx });
    if (!verdict.allow) return verdict;
  }
  let deletes = args.includes('-delete') ? '-delete' : '';
  // What it changes of what it finds (a delete, an edit in place, a chmod, a script with {} in it): from a stage held to its folders, only there.
  let changes = deletes;
  for (let i = 0; i < args.length; i++) {
    if (!['-exec', '-execdir', '-ok', '-okdir'].includes(args[i]!)) continue;
    const end = args.findIndex((a, j) => j > i && (a === ';' || a === '+' || a === '\\;'));
    const run = args.slice(i + 1, end === -1 ? undefined : end).filter((a) => a !== '\\');
    const argv = run.filter((a) => a !== '{}');
    const verdict = await checkSimple({ simple: { words: argv, redirects: [], herestring: null, producers: [] }, dir, ctx });
    if (!verdict.allow) return verdict;
    const [first, ...rest] = stripPrefixes(argv);
    if (first !== undefined && commandName(first) === 'rm' && recursive(rest)) deletes = `${args[i]} rm -r`;
    const [command, ...marked] = stripPrefixes(run.map((a) => a.split('{}').join(INPUT)));
    const name = command === undefined ? undefined : commandName(command);
    if (!changes && name !== undefined && ((await writesInput({ cmd: name, args: marked, dir, ctx })) || (SHELLS.has(name) && marked.some((a) => a.includes(INPUT))))) changes = `${args[i]} ${name}`;
  }
  const roots = findRoots(args);
  if (changes && args.includes('-files0-from')) return deny(`find -files0-from … ${changes}: it searches the folders a file names, which the guard cannot see: name them`);
  if (changes && ctx.writeRoots) {
    for (const root of roots) {
      const verdict = checkWrites({ targets: [root], cmd: `find ${root} … ${changes}`, dir, ctx });
      if (!verdict.allow) return verdict;
      if (!(await checkRm({ args: ['-r', '--', resolveIn({ dir, p: root, ctx })!], dir, ctx })).allow && !sparesGit(args, root)) {
        return deny(`find ${root} … ${changes} could change .git or what is in it: match by -name (not .git, config, HEAD…), without ! or -o, or run it from a folder inside the repository`);
      }
    }
  }
  if (!deletes) return allow;
  // Without a test (`find dir -delete`) the whole folder goes, as with `rm -r dir`. With one (`-name '*.log'`) only
  // matches inside it do: that folder must be where `rm -r` of something inside it would be allowed.
  const filtered = args.some((a) => FIND_TESTS.has(a));
  if (!filtered) return checkRm({ args: ['-r', ...roots], dir, ctx });
  for (const root of roots) {
    const abs = resolveIn({ dir, p: root, ctx });
    if (abs === null) return lost(`find ${root} … ${deletes}`);
    const verdict = await checkRm({ args: ['-r', path.join(abs, 'x')], dir, ctx });
    if (!verdict.allow) return deny(`find ${root} … ${deletes}: ${verdict.reason}`);
    // rm -r of a match takes all in it: from the workspace or above a repository, the match can be a repository.
    const holds = [ctx.workspace, ...(ctx.repoDirs || [])].some((r) => within(path.resolve(r), abs));
    if (deletes !== '-delete' && holds && !(await ctx.isRepoRoot(abs))) {
      return deny(`find ${root} … ${deletes} could delete a repository or the workspace (${abs} holds them): run it from inside the repository`);
    }
    // From a folder rm -r may not take whole (the repository's root, a folder above it) a match can be .git or what
    // is in it (`-name config`, `! -name src`, `-type d -empty`): only names that are none of git's are deleted there.
    if (!(await checkRm({ args: ['-r', '--', abs], dir, ctx })).allow && !sparesGit(args, root)) {
      return deny(`find ${root} … ${deletes} could delete .git or what is in it: match by -name (not .git, config, HEAD…), without ! or -o, or run it from a folder inside the repository`);
    }
  }
  return allow;
}

interface CheckRmArgs {
  args: string[];
  dir: Dir;
  ctx: GuardContext;
}

async function checkRm({ args, dir, ctx }: CheckRmArgs): Promise<Verdict> {
  if (!recursive(args)) return allow;
  const home = ctx.home ?? os.homedir();
  const ws = path.resolve(ctx.workspace);
  // Repos configured outside the workspace folder are as much the task's ground as the workspace itself.
  const roots = [ws, ...(ctx.repoDirs || []).map((d) => path.resolve(d))];
  const tmp = path.resolve(os.tmpdir());
  const dashdash = args.indexOf('--');
  const targets = args.filter((a, i) => (dashdash !== -1 && i > dashdash) || (!a.startsWith('-') && (dashdash === -1 || i < dashdash)));

  for (const t of targets) {
    if (/^(\.\/?)?\*$|^\.{1,2}\/?$|^\/\*?$|^~\/?\*?$|^\$\{?HOME\}?\/?\*?$/.test(t)) return deny(`rm -r ${t} is not allowed`);
    // A variable or command substitution could be anything; its value is not known here.
    if (/\$(?!\{?HOME\}?(\/|$))|`/.test(t)) return deny(`rm -r ${t}: spell out the path instead of a variable`);
    // `~user`, `~+` and `~-` are other folders (a home, the current or the last one): the shell knows which.
    if (/^~(?!\/|$)/.test(t)) return deny(`rm -r ${t}: spell out the path instead of ${t.split('/')[0]}`);
    // A pattern (`*/`, `?*`, `[a-z]*`) matches what the shell finds: it deletes from the folder it starts in, which is
    // checked as if its whole content went. `build/*` is fine, `*/` in the repo's root is the repo.
    const glob = t.search(/[*?[]/);
    if (glob !== -1) {
      if (/\.\./.test(t.slice(glob))) return deny(`rm -r ${t}: a pattern that climbs out with .. is not allowed`);
      const from = resolveIn({ dir, p: t.slice(0, glob).replace(/[^/]*$/, '') || '.', ctx });
      if (from === null) return lost(`rm -r ${t}`);
      const verdict = await checkRm({ args: ['-r', '--', from], dir, ctx });
      if (!verdict.allow) return deny(`rm -r ${t} deletes what is in ${from}: ${verdict.reason}`);
      continue;
    }
    const abs = resolveIn({ dir, p: t.replace(/\/\*$/, ''), ctx });
    if (abs === null) return lost(`rm -r ${t}`);
    const inside = (root: string): boolean => abs === root || abs.startsWith(root + path.sep);
    const contains = (root: string): boolean => root === abs || root.startsWith(abs + path.sep);
    if (abs === '/' || abs === home || roots.some(contains)) return deny(`rm -r ${t} would delete ${abs}, which contains the workspace, a repository or your home`);
    const ground = roots.some(inside);
    if (ground && (await ctx.isRepoRoot(abs))) return deny(`rm -r ${t} would delete the repository ${abs}`);
    if (ground && inGitMetadata(abs)) return deny(`rm -r ${t} would delete git metadata`);
    if (!ground && !inside(tmp) && !inside('/tmp') && !inside('/private/tmp')) return deny(`rm -r outside the workspace and its repos (${abs}) is not allowed; ask the user`);
  }
  return allow;
}

export type { GuardContext, Verdict as GuardVerdict };
export { guardBash, inGitMetadata, inside, outsideLabel, simpleCommands, AI_CREDIT };
