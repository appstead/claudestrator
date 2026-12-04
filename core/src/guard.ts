// The Bash guard. Commands are split into simple commands and tokenized, so words inside quotes,
// comments or heredoc bodies never trigger a rule, and `bash -c` / `$(…)` / `eval` / `find -exec` are checked inside.
// A command is recognised by its name whatever path it is called by (`/usr/bin/git`), after shell keywords
// (`if`, `then`, `do`, `{`, `!`) and wrappers that run their arguments (`timeout 60`, `nice -n 5`, `env -i`, `xargs`).
import * as os from 'os';
import * as path from 'path';
import type { Policy } from './types';
import { AI_CREDIT, checkGh, checkGit, checkGlab, gitEnvRefusal } from './guard-git';
import { allow, deny, lost } from './guard-verdict';
import type { Dir, Verdict } from './guard-verdict';
import { INPUT, KEYWORDS, TOO_MANY_BRACES, commandName, flagSet, optionValues, parseOptions, plainWords, redirectTargets, resolveIn, simpleCommands, splitPrefixes, stripPrefixes, unquoted, withoutRedirects, wordsOf } from './shell';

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
  task?: { taskId: string; canPush: boolean } | undefined;
  agent?: boolean | undefined;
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
  branchOf(dir: string): Promise<string | null>;
  isRepoRoot(dir: string): Promise<boolean>;
  readFile(file: string): Promise<string | null>;
  /** The whole command line, as guardBash got it: what else in it may write a script a command of it reads. */
  line?: string | undefined;
}

/**
 * Whether a path is in git metadata: a `.git` folder in any case (macOS and Windows file systems ignore it), with the
 * trailing dots or spaces Windows drops, by the stream name Windows also opens it by (`.git::$INDEX_ALLOCATION`), and
 * by its short name (`GIT~1`).
 */
const inGitMetadata = (p: string): boolean =>
  p.split(/[\\/]/).some((s) => {
    const name = s.replace(/:.*$/s, '').replace(/[. ]+$/, '').toLowerCase();
    return name === '.git' || /^git~\d+$/.test(name);
  });


/**
 * ctx: { policy, cwd, workspace, home?, task?: { taskId, canPush }, agent?: boolean,
 *        branchOf(dir) → string|null, isRepoRoot(dir) → boolean, readFile(file) → string|null }
 */
async function guardBash(command: string, ctx: GuardContext): Promise<Verdict> {
  return guardIn({ command, ctx: { ...ctx, line: command }, start: ctx.cwd });
}

/** Commands that start a loop: a `cd` in one may run any number of times. */
const LOOPS = new Set(['for', 'while', 'until', 'select']);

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
  const anywhere = new Set<Dir>(here);
  const pushed: Dir[] = [];
  let loops = 0;
  const segments = simpleCommands(command);
  for (const [index, { text, and }] of segments.entries()) {
    const dirs = and ? here : [...anywhere];
    // What is piped in: the segments before it that pipe on, unless the command reads a file or a here-document instead.
    const producers: string[] = [];
    for (let j = index - 1; j >= 0 && segments[j]!.piped && !/</.test(unquoted(text)); j--) producers.unshift(segments[j]!.text);
    const simple: Simple = { ...withoutRedirects(wordsOf(text)), redirects: redirectTargets(text), producers };
    for (const w of simple.words) {
      if (LOOPS.has(w)) loops++;
      else if (w === 'done') loops = Math.max(0, loops - 1);
      else if (!KEYWORDS.has(w)) break;
    }
    for (const dir of dirs) {
      const verdict = await checkSimple({ simple, dir, ctx });
      if (!verdict.allow) return verdict;
    }
    const [first, ...args] = stripPrefixes(simple.words);
    const cmd = first === undefined ? '' : commandName(first);
    let next = dirs;
    if (cmd === 'cd' || cmd === 'pushd') {
      let to = cdTarget(cmd, args);
      if (to !== null && cdpath && !/^(\/|~|\$|\.{1,2}(\/|$))/.test(to)) to = null;
      next = loops ? [null] : [...new Set(dirs.map((d) => (to === null ? null : resolveIn({ dir: d, p: to, ctx }))))];
      if (cmd === 'pushd') pushed.push(...dirs);
    } else if (cmd === 'popd') {
      // Back to where a pushd left from: any of them, as one that failed pushed nothing.
      next = loops || args.length || !pushed.length ? [null] : [...new Set(pushed)];
    } else if (cmd === 'eval') {
      next = [null]; // a cd in it moves this shell
    }
    here = next;
    for (const d of next) anywhere.add(d);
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
  const split = splitPrefixes(simple.words);
  const [first, ...args] = split.argv;
  // A redirection with no command (`> f`, what `x &> f` was split into before) still writes its file.
  if (!first) return checkWrites({ targets: simple.redirects, cmd: 'a redirection', dir, ctx });
  // One word that is a whole command (`watch "git push"`): the shell splits it again. A path with spaces in its
  // folders (`"/Users/A B/bin/git"`) is still the command its name says.
  if (/\s/.test(path.basename(first))) {
    const writes = checkWrites({ targets: simple.redirects, cmd: 'a redirection', dir, ctx });
    return writes.allow ? guardIn({ command: split.argv.join(' '), ctx, start: dir }) : writes;
  }
  // A command named by what only the shell knows (`$CMD`, `$(which git)`, a pattern) cannot be checked.
  if (ctx.agent && first !== '[' && first !== '[[' && /[$`*?[\]{}]/.test(first)) return deny(`${first} is not a command the guard can read: spell out its name`);
  const cmd = commandName(first);
  const env = ctx.agent ? gitEnvRefusal({ cmd, env: split.env, args }) : null;
  if (env) return env;
  if (ctx.agent && split.fed && FED_CLIS.has(cmd) && !inputAfterDashes(args)) return deny(`${cmd} with arguments xargs or parallel read from input is not allowed: the guard cannot see them, and they can be a subcommand or an option; name them, or put the input after -- (xargs -I{} ${cmd} … -- {})`);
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
    const [first, ...args] = splitPrefixes(withoutRedirects(wordsOf(text)).words).argv;
    if (first === undefined) return 'one of the commands piped in cannot be read';
    const cmd = commandName(first);
    // The first has nothing to pass on: it must list.
    if (index > 0 && passesOn(cmd, args)) continue;
    const outside = await listsOutside({ cmd, args, dir, ctx });
    if (outside) return outside;
  }
  return null;
}

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'fish', 'ash', 'hush', 'mksh', 'yash', 'posh', 'csh', 'tcsh']);

/** Options that take a value, of the commands that copy, move or link files. */
const COPY_VALUED: Record<string, string[]> = {
  cp: ['-t', '--target-directory', '-S', '--suffix'],
  mv: ['-t', '--target-directory', '-S', '--suffix'],
  ln: ['-t', '--target-directory', '-S', '--suffix'],
  install: ['-t', '--target-directory', '-S', '--suffix', '-m', '--mode', '-o', '--owner', '-g', '--group', '--strip-program'],
  rsync: ['-e', '--rsh', '--exclude', '--include', '--filter', '-f', '--files-from', '--exclude-from', '--include-from', '--chmod', '--chown', '--log-file', '--backup-dir', '-T', '--temp-dir', '--partial-dir', '--compare-dest', '--copy-dest', '--link-dest', '--suffix', '--rsync-path', '--password-file', '--port', '--bwlimit', '--timeout', '--max-size', '--min-size', '-B', '--block-size', '--out-format', '-M', '--remote-option'],
};

/** The folder of `-t DIR`, `-tDIR`, `-rt DIR`, `--target-directory=DIR`: where cp, mv, ln or install put what they are given. */
function targetDirectory(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--') return undefined;
    if (a === '--target-directory') return args[i + 1];
    if (a.startsWith('--target-directory=')) return a.slice('--target-directory='.length);
    // In a cluster of short options `t` takes the rest of it, or the next word.
    const t = a.match(/^-[A-Za-z]*?t(.*)$/s);
    if (t) return t[1] || args[i + 1];
  }
  return undefined;
}

/**
 * What cp, mv, ln, install, rsync or ditto write: the destination, and in it each source's name, as a destination
 * that is a folder takes it (`cp -r /tmp/e/.claude .` writes ./.claude), or the folder of `-t`.
 */
function copied(cmd: string, args: string[]): string[] {
  const words = plainWords(args, COPY_VALUED[cmd] ?? []);
  const into = cmd === 'rsync' || cmd === 'ditto' ? undefined : targetDirectory(args);
  // `ln -s ../x` makes ./x.
  if (into === undefined && words.length === 1 && cmd === 'ln') return [path.basename(words[0]!)];
  const dest = into ?? words[words.length - 1];
  if (dest === undefined) return [];
  const sources = into === undefined ? words.slice(0, -1) : words;
  return [dest, ...sources.map((s) => path.join(dest, path.basename(s.replace(/\/+$/, '')) || '.'))];
}

/** The name a download takes from its address: the last part of its path (`https://x/a/pre-commit?y` → pre-commit). */
const urlName = (url: string): string => path.basename(url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '').replace(/[?#].*$/s, ''));

/** A file named by what a server sends (`curl -J`, `wget -r`): nobody can check it before. */
const FROM_SERVER = '$NAME_FROM_SERVER';

const CURL_LONG = ['--output', '--output-dir', '--dump-header', '--cookie-jar', '--trace', '--trace-ascii', '--stderr', '--etag-save', '--libcurl', '--hsts', '--alt-svc', '--config', '--header', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--form', '--user', '--user-agent', '--referer', '--request', '--proxy', '--max-time', '--connect-timeout', '--retry', '--cookie', '--cacert', '--cert', '--key', '--upload-file', '--write-out', '--range', '--resolve', '--url'];
const WGET_LONG = ['--output-document', '--output-file', '--append-output', '--directory-prefix', '--execute', '--input-file', '--tries', '--timeout', '--wait', '--user-agent', '--header', '--post-data', '--post-file', '--body-data', '--method', '--user', '--password', '--level', '--accept', '--reject', '--domains', '--include-directories', '--exclude-directories', '--base', '--config', '--save-cookies', '--load-cookies', '--rejected-log', '--warc-file', '--quota', '--limit-rate', '--cut-dirs'];
const TAR_LONG = ['--file', '--directory', '--files-from', '--exclude-from', '--blocking-factor', '--format', '--starting-file', '--newer', '--label', '--listed-incremental', '--info-script', '--new-volume-script', '--use-compress-program', '--to-command', '--exclude', '--transform', '--xform', '--owner', '--group', '--mode', '--mtime', '--checkpoint-action', '--index-file', '--rsh-command', '--rmt-command', '--suffix', '--strip-components', '--record-size', '--tape-length', '--volno-file', '--warning', '--sort'];
const PATCH_LONG = ['--prefix', '--directory', '--ifdef', '--fuzz', '--input', '--output', '--strip', '--reject-file', '--version-control', '--basename-prefix', '--suffix', '--get', '--quoting-style', '--read-only'];

/** The files curl writes: -o (in --output-dir), the name -O takes from the address, headers, cookies, traces. */
function curlWrites(args: string[]): string[] {
  const p = parseOptions({ args, short: 'AbcCdDeEFHKmoPQrtTuUwxXyYz', long: CURL_LONG });
  const [outDir] = p.values('--output-dir');
  const inDir = (f: string): string => (outDir !== undefined && !/^[/~$]/.test(f) ? path.join(outDir, f) : f);
  const files = p.values('-o', '--output').filter((f) => f !== '-').map(inDir);
  if (['-O', '--remote-name', '--remote-name-all'].some((f) => p.flags.has(f))) {
    const fromServer = p.flags.has('-J') || p.flags.has('--remote-header-name');
    files.push(...[...p.plain, ...p.values('--url')].map((u) => (fromServer ? FROM_SERVER : urlName(u))).filter(Boolean).map(inDir));
  }
  return [...files, ...p.values('-D', '--dump-header', '-c', '--cookie-jar', '--trace', '--trace-ascii', '--stderr', '--etag-save', '--libcurl', '--hsts', '--alt-svc').filter((f) => f !== '-')];
}

/** The files wget writes: -O, logs and cookies, else each address's name in -P's folder (-e sets them too). */
function wgetWrites(args: string[]): string[] {
  const p = parseOptions({ args, short: 'OoaPtTwQUeiBDIXARln', long: WGET_LONG });
  // `-e output_document=~/.zshrc` is -O as a wgetrc command.
  const settings = p.values('-e', '--execute').map((e) => e.match(/^\s*([\w-]+)\s*=\s*(.*)$/s)).filter((m): m is RegExpMatchArray => m !== null);
  const setting = (name: string): string[] => settings.filter((m) => m[1]!.replace(/[_-]/g, '').toLowerCase() === name).map((m) => m[2]!);
  const document = [...p.values('-O', '--output-document'), ...setting('outputdocument')].filter((f) => f !== '-');
  const logs = [...p.values('-o', '--output-file', '-a', '--append-output', '--save-cookies', '--rejected-log'), ...setting('logfile')];
  if (document.length || p.values('-O', '--output-document').length) return [...document, ...logs];
  const prefix = [...p.values('-P', '--directory-prefix'), ...setting('dirprefix')].pop() ?? '.';
  const fromServer = ['-r', '--recursive', '-m', '--mirror', '-p', '--page-requisites', '--content-disposition'].some((f) => p.flags.has(f));
  return [...logs, ...p.plain.map((u) => path.join(prefix, fromServer ? FROM_SERVER : urlName(u) || 'index.html'))];
}

/** tar's short options that take a value. */
const TAR_SHORT = 'fCTXbHKLNVgFI';
/** tar's arguments with the old style spelled out: `tar xzf a.tgz` is `tar -xzf a.tgz`. */
const tarArgs = (args: string[]): string[] => (args[0] && /^[A-Za-z]+$/.test(args[0]) ? [`-${args[0]}`, ...args.slice(1)] : args);

/** What tar writes: the folder it extracts into (anywhere with -P), or the archive it creates or adds to. */
function tarWrites(args: string[]): string[] {
  const p = parseOptions({ args: tarArgs(args), short: TAR_SHORT, long: TAR_LONG });
  const has = (...f: string[]): boolean => f.some((x) => p.flags.has(x));
  if (has('-x', '--extract', '--get')) {
    if (has('-P', '--absolute-names')) return ['/'];
    const into = p.values('-C', '--directory');
    return (into.length ? into : ['.']).map((d) => path.join(d, 'x'));
  }
  if (has('-c', '--create', '-r', '--append', '-u', '--update', '-A', '--concatenate', '--catenate', '--delete')) return p.values('-f', '--file').filter((f) => f !== '-');
  return [];
}

/** What patch writes: the file it is given (in -d's folder), -o, the reject file, backups by -B, and what is in -d. */
function patchWrites(args: string[]): string[] {
  const p = parseOptions({ args, short: 'BdDFiopVYzrg', long: PATCH_LONG });
  const [into] = p.values('-d', '--directory').slice(-1);
  const inDir = (f: string): string => (into !== undefined && !/^[/~$]/.test(f) ? path.join(into, f) : f);
  return [
    ...(into !== undefined ? [path.join(into, 'x')] : []),
    ...p.plain.slice(0, 1),
    ...p.values('-o', '--output', '-r', '--reject-file'),
    ...p.values('-B', '--prefix').map((b) => `${b}x`),
  ]
    .filter((f) => f !== '-')
    .map(inDir);
}

/** openssl's options whose value is a file it writes. */
const OPENSSL_OUT = new Set(['-out', '-keyout', '-writerand', '-outdir', '-keylogfile', '-sess_out', '-certout', '-respout', '-outfile', '-dumpdir']);

/** What openssl writes: `-out F`, `-keyout F`, `-writerand F`, the `.srl` serial file of `-CAcreateserial`. */
function opensslWrites(args: string[]): string[] {
  const files: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (OPENSSL_OUT.has(a) && args[i + 1] !== undefined) files.push(args[i + 1]!);
  }
  const ca = args.indexOf('-CA');
  if (args.includes('-CAcreateserial') && ca !== -1 && args[ca + 1] !== undefined) files.push(args[ca + 1]!.replace(/\.[^./]*$/, '') + '.srl');
  return files.filter((f) => f !== '-');
}

/** What ssh-keygen writes: the key given with -f and its .pub, unless the options only read it (-l, -y, -F…). */
function sshKeygenWrites(args: string[]): string[] {
  const p = parseOptions({ args, short: 'aCDEFfGIJMmNnOPRrSsTtVWwYzbd', long: [] });
  const has = (...f: string[]): boolean => f.some((x) => p.flags.has(x) || p.values(x).length > 0);
  const keys = p.values('-f');
  // `-Y sign` writes <file>.sig next to each file it signs.
  const signs = p.values('-Y').includes('sign') ? p.plain.map((f) => `${f}.sig`) : [];
  return has('-l', '-y', '-F', '-e', '-B') && !has('-p', '-R', '-H', '-U', '-A', '-c', '-k', '-g', '-i') ? signs : [...keys, ...keys.map((k) => `${k}.pub`), ...signs];
}

/** What zip writes: the archive (the first plain word, or -O), and -b's folder for temporary files. */
function zipWrites(args: string[]): string[] {
  const p = parseOptions({ args, short: 'btnxiPOsZ', long: ['--output-file', '--temp-path', '--exclude', '--include', '--password', '--suffixes', '--split-size'] });
  return [...p.plain.slice(0, 1), ...p.values('-O', '--output-file'), ...p.values('-b', '--temp-path').map((d) => path.join(d, 'x'))].filter((f) => f !== '-');
}

/** What `split [options] [file [prefix]]` writes: files starting with prefix (`x` when there is none). */
function splitWrites(args: string[]): string[] {
  const words = plainWords(args, ['-a', '-b', '-C', '-l', '-n', '-t', '-p', '--suffix-length', '--bytes', '--line-bytes', '--lines', '--number', '--separator']);
  return [words[1] ?? 'x'];
}

/** What xxd writes: its second plain word, in any mode (`xxd -r in out`). */
function xxdWrites(args: string[]): string[] {
  return plainWords(args, ['-c', '-g', '-l', '-s', '-o', '-n', '-cols', '-groupsize', '-len', '-seek', '-name']).slice(1, 2).filter((f) => f !== '-');
}

/** What sqlite3 writes: the database (a file unless it is :memory: or -readonly) and the files its dot-commands and SQL name. */
function sqliteWrites(args: string[]): string[] {
  const words = plainWords(args, ['-cmd', '-init', '-separator', '-newline', '-nullvalue', '-vfs', '-mmap', '-nonce', '-A']);
  const [db, ...sql] = words;
  const named: string[] = [];
  for (const text of [...sql, ...optionValues(args, ['-cmd'])]) {
    for (const m of text.matchAll(/(?:^|[;\n])\s*\.(?:output|once|backup|save|log|dump|clone|recover|excel|import|read)\s+(?:-\w+\s+)*('[^']*'|"[^"]*"|\S+)/gi)) named.push(m[1]!.replace(/^['"]|['"]$/g, ''));
    for (const m of text.matchAll(/\b(?:vacuum\s+into|attach(?:\s+database)?)\s+'([^']*)'/gi)) named.push(m[1]!);
    for (const m of text.matchAll(/\bwritefile\(\s*'([^']*)'/gi)) named.push(m[1]!);
    if (/\bwritefile\(\s*[^'\s]/i.test(text)) named.push(FROM_SERVER);
  }
  const database = db !== undefined && db !== '' && !db.startsWith(':memory:') && !args.includes('-readonly') ? [db] : [];
  return [...database, ...named.filter((f) => f !== '-' && f !== 'stdout' && f !== 'stderr')];
}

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
  const segments = simpleCommands(ctx.line).map(({ text }) => ({ words: withoutRedirects(wordsOf(text)).words, redirects: redirectTargets(text) }));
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


/**
 * The files chmod, chown or chgrp change: the plain words after the mode or the owner (`-x` and `-rw` are modes, not
 * options), or all of them with `--reference`, which takes the mode from a file.
 */
function ownedFiles(args: string[]): string[] {
  const words: string[] = [];
  let ended = false;
  for (const a of args) {
    if (ended || !a.startsWith('-') || /^-[rwxXst]+$/.test(a)) words.push(a);
    else if (a === '--') ended = true;
  }
  return args.some((a) => a === '--reference' || a.startsWith('--reference=')) ? words : words.slice(1);
}

/** Files a command writes by what it is: not what a build or a test run writes on the side. */
function writeTargets(cmd: string, args: string[]): string[] {
  const plain = args.filter((a) => !a.startsWith('-'));
  switch (cmd) {
    case 'tee':
    case 'touch':
    case 'mkdir':
    case 'rmdir':
    case 'truncate':
    case 'rm':
    case 'unlink':
    case 'shred':
    case 'sponge':
      return plain;
    case 'mv':
      return [...plain, ...copied(cmd, args)]; // and what it moves away
    case 'install':
      return flagSet(args).has('-d') ? plain : copied(cmd, args);
    case 'cp':
    case 'ln':
    case 'rsync':
    case 'ditto':
      return [...copied(cmd, args), ...(cmd === 'rsync' ? parseOptions({ args, short: 'T', long: ['--log-file', '--backup-dir', '--temp-dir', '--partial-dir'] }).values('--log-file', '--backup-dir', '-T', '--temp-dir', '--partial-dir').map((d) => path.join(d, 'x')) : [])];
    case 'curl':
      return curlWrites(args);
    case 'wget':
      return wgetWrites(args);
    case 'sort':
      return parseOptions({ args, short: 'kotST', long: ['--output', '--key', '--field-separator', '--buffer-size', '--temporary-directory', '--files0-from', '--batch-size', '--parallel', '--compress-program', '--random-source'] }).values('-o', '--output');
    case 'shuf':
      return parseOptions({ args, short: 'ino', long: ['--output', '--input-range', '--head-count', '--random-source'] }).values('-o', '--output');
    case 'iconv':
      return parseOptions({ args, short: 'fto', long: ['--output', '--from-code', '--to-code'] }).values('-o', '--output');
    case 'uniq':
      return plainWords(args, ['-f', '-s', '-w', '--skip-fields', '--skip-chars', '--check-chars']).slice(1, 2);
    case 'tar':
    case 'bsdtar':
      return tarWrites(args);
    case 'unzip': {
      const p = parseOptions({ args, short: 'dP', long: [] });
      if (['-p', '-l', '-t', '-v', '-Z', '-z'].some((f) => p.flags.has(f))) return [];
      return [path.join(p.values('-d').pop() ?? '.', 'x')];
    }
    case '7z':
    case '7za':
    case '7zz': {
      // `7z a|u|d archive` writes the archive; `x` and `e` write where -o says.
      if (['a', 'u', 'd', 'rn'].includes(args[0] ?? '')) return args.slice(1, 2).filter((a) => !a.startsWith('-'));
      if (!['x', 'e'].includes(args[0] ?? '')) return [];
      const out = args.find((a) => a.startsWith('-o'));
      return [path.join(out ? out.slice(2) : '.', 'x')];
    }
    case 'patch':
      return patchWrites(args);
    // Each file is replaced by its archive or what it unpacks to, in its folder.
    case 'gzip':
    case 'gunzip':
    case 'bzip2':
    case 'bunzip2':
    case 'xz':
    case 'unxz':
      return ['-c', '--stdout', '--to-stdout', '-t', '--test', '-l', '--list'].some((f) => flagSet(args).has(f)) ? [] : plain;
    case 'chmod':
    case 'chown':
    case 'chgrp':
      return ownedFiles(args);
    case 'dd':
      return args.filter((a) => a.startsWith('of=')).map((a) => a.slice(3));
    case 'openssl':
      return opensslWrites(args);
    case 'ssh-keygen':
      return sshKeygenWrites(args);
    case 'zip':
      return zipWrites(args);
    case 'gpg':
    case 'gpg2':
      return optionValues(args, ['--output', '-o']).filter((f) => f !== '-');
    case 'base64':
      return parseOptions({ args, short: 'io', long: ['--output', '--input'] }).values('-o', '--output').filter((f) => f !== '-');
    case 'split':
      return splitWrites(args);
    case 'xxd':
      return xxdWrites(args);
    case 'sqlite3':
      return sqliteWrites(args);
    case 'awk':
    case 'gawk':
    case 'mawk':
    case 'nawk':
    case 'original-awk':
    case 'bwk-awk':
    case 'goawk':
      return awkWrites(args);
    case 'sed':
      return [...new Set(sedReadings(args).flatMap((sed) => [...(sed.inPlace ? sed.files : []), ...sed.scripts.flatMap((script) => sedEffects(script).writes)]))];
    case 'perl': {
      if (!args.some((a) => /^-[A-Za-z]*i/.test(a) || a.startsWith('--in-place'))) return [];
      // The files are the plain arguments after the script: the one given with -e/-f, else the first plain one.
      const files: string[] = [];
      let script = false;
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (a === '-e' || a === '--expression' || a === '-f' || a === '--file') {
          i++;
          script = true;
        } else if (a.startsWith('-')) continue;
        else if (!script) script = true;
        else files.push(a);
      }
      return files;
    }
    default:
      return [];
  }
}

const TEMP_DIRS = (): string[] => [...new Set([path.resolve(os.tmpdir()), '/tmp', '/private/tmp'])];

const within = (abs: string, root: string): boolean => abs === root || abs.startsWith(root + path.sep);

/**
 * Paths as the file system compares them: macOS and Windows ignore case by default, so `.CLAUDE/settings.json` is
 * `.claude/settings.json` once written. Folding on a case-sensitive volume there only refuses a little more.
 */
const CASELESS = process.platform === 'darwin' || process.platform === 'win32';
const fold = (p: string): string => (CASELESS ? p.toLowerCase() : p);
const inside = (abs: string, root: string): boolean => within(fold(abs), fold(root));

/**
 * Whether a path is a CLAUDE.local.md, at any depth and in any case (with the trailing dots or spaces Windows drops):
 * instructions the next agent's session loads, and git-ignored, so no diff shows a change.
 */
const localInstructions = (p: string): boolean => path.basename(p).replace(/[. ]+$/, '').toLowerCase() === 'claude.local.md';

/** What a path of `Engine.runsOutside` is: Claude Code's or VS Code's settings, its local instructions, or the hooks folder git runs. */
const outsideLabel = (p: string): string =>
  localInstructions(p)
    ? "Claude Code's local instructions (CLAUDE.local.md) of the repo"
    : /(^|[\\/])(\.claude|\.mcp\.json)$/i.test(p)
      ? "Claude Code's settings and MCP servers of the repo"
      : /(^|[\\/])\.vscode$/i.test(p)
        ? "VS Code's settings and tasks of the repo"
        : 'the hooks folder git runs';

/** Why an agent does not write a CLAUDE.local.md. */
const LOCAL_INSTRUCTIONS = "CLAUDE.local.md holds instructions the next agent's session loads, and it is git-ignored, so no diff shows a change; a change there is yours to make";

/** What a write there would change that is not an agent's: git metadata, or what runs outside the sandbox. Null: none. */
function ownedBy(abs: string, ctx: GuardContext): string | null {
  if (inGitMetadata(abs)) return 'git metadata';
  const root = (ctx.runsOutside || []).find((h) => inside(abs, path.resolve(h)));
  return root ? `${outsideLabel(root)}, which run outside the sandbox` : null;
}

/**
 * For an agent's command that writes the repo's Claude Code or VS Code settings: the way that works. Its Write or Edit
 * tool is refused too, but Claudestrator keeps that change and puts it to the user; a command's is lost.
 */
function settingsWay(abs: string, ctx: GuardContext): string {
  const root = ctx.agent ? (ctx.runsOutside || []).find((h) => inside(abs, path.resolve(h))) : undefined;
  return root && /^\.(claude|mcp\.json|vscode)$/i.test(path.basename(root)) ? '. To change it, use the Write or Edit tool instead: Claudestrator keeps that change and puts it to the user when your step ends' : '';
}

interface CheckWritesArgs {
  targets: string[];
  cmd: string;
  dir: Dir;
  ctx: GuardContext;
}

/** An agent writes only where its stage works (or a temp folder), and never into git metadata. */
function checkWrites({ targets, cmd, dir, ctx }: CheckWritesArgs): Verdict {
  if (!ctx.writeRoots || !targets.length) return allow;
  const roots = ctx.writeRoots.map((r) => path.resolve(r));
  for (const t of targets) {
    if (/^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/.test(t)) continue;
    if (/\$(?!\{?HOME\}?(\/|$))|`/.test(t)) return deny(`${cmd} writes to ${t}: spell out the path instead of a variable`);
    const abs = resolveIn({ dir, p: t, ctx });
    if (abs === null) return lost(`${cmd} writes ${t}`);
    if (localInstructions(abs)) return deny(`${cmd} writes ${abs}: ${LOCAL_INSTRUCTIONS}`);
    const owned = ownedBy(abs, ctx);
    if (owned) return deny(`${cmd} would write into ${owned} (${abs}); Claudestrator owns git${settingsWay(abs, ctx)}`);
    if ((ctx.protect || []).some((p) => inside(abs, path.resolve(p)))) return deny(`${cmd} writes ${abs}: Claudestrator's config and task state are not an agent's to change`);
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
  const kept = [...(ctx.runsOutside || []), ...(ctx.protect || [])].map((p) => path.resolve(p));
  for (const s of link.sources) {
    if (/\$(?!\{?HOME\}?(\/|$))|`/.test(s)) return deny(`${cmd} links to ${s}: spell out the path instead of a variable`);
    // A symlink's target counts from where the link is (`ln -s ../.git/config src/cfg`), a hard link's from here.
    const here = resolveIn({ dir, p: s, ctx });
    if (here === null) return lost(`${cmd} links to ${s}`);
    const fromLink = [resolveIn({ dir: at, p: s, ctx })!, resolveIn({ dir: path.dirname(at), p: s, ctx })!];
    for (const abs of [here, ...fromLink]) {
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
    // `-c`, also combined with other flags: `-lc`, `-ec`, `-xc`.
    const c = args.findIndex((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a));
    if (c !== -1) return inner(args[c + 1] ?? '');
    const file = args.find((a) => !a.startsWith('-') && !a.startsWith('+'));
    if (!ctx.agent || args.some((a) => a === '--version' || a === '--help')) return allow;
    if (!file || args.includes('-s') || FROM_INPUT.test(file)) return fromInput();
    if (unreadable(file)) return deny(`${cmd} ${file}: spell out the script's path`);
    return allow;
  }
  if (cmd === 'source' || cmd === '.') {
    const [file] = args;
    if (!ctx.agent || file === undefined) return allow;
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
  if (ctx.agent && UNFOLLOWED.has(cmd) && !(cmd === 'run-parts' && args.some((a) => a === '--test' || a === '--list'))) return deny(`agents do not run ${cmd}: it runs commands the guard does not see`);
  if (ctx.agent && cmd === '--install') return deny('busybox --install writes links to its applets into a folder: not for agents');
  // They run commands later, outside any check.
  if (ctx.agent && ['at', 'batch', 'crontab'].includes(cmd) && !args.includes('-l')) return deny(`agents do not schedule commands (${cmd}): they would run later, unchecked`);
  if (cmd === 'find') return checkFind({ args, dir, ctx });
  if (cmd === 'git') return checkGit({ all: args, cwd: dir, ctx, writes: (targets, name, where) => checkWrites({ targets, cmd: name, dir: where, ctx }) });
  if (cmd === 'gh') return checkGh({ all: args, dir, ctx });
  if (cmd === 'glab') return checkGlab({ all: args, dir, ctx });
  if (cmd === 'rm') return checkRm({ args, dir, ctx });
  // `npm@10`, `yarn@4` (through corepack or npx) are npm and yarn.
  const tool = cmd.replace(/(?<=.)@.*$/, '');
  if (ctx.agent && drivesClaudestrator(tool, args)) return deny('agents do not drive Claudestrator (claudestrator): starting, answering and stopping tasks is for the person it works for');
  const run = runs(tool, args);
  if (run) {
    const verdict = await checkSimple({ simple: { words: run, redirects: [], herestring, producers: [] }, dir, ctx });
    if (!verdict.allow) return verdict;
  }
  if (ctx.agent && publishes(tool, args)) return deny(`${cmd} ${plainWords(args, VALUED[tool] ?? []).slice(0, 2).join(' ')} publishes a package or an image, or changes one in its registry; releases are for humans`);
  // The keychain holds gh's token and Claude Code's own; the sandbox does not close it. `security` reads it with any
  // option first (-q) or from stdin (-i), and git's credential helpers print what it holds for a host.
  if (ctx.agent && cmd === 'security') return deny('agents do not use the keychain (security)');
  if (ctx.agent && cmd.startsWith('git-credential')) return deny(`agents do not run ${cmd}: it prints stored credentials`);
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
    if (ctx.agent && ['send-keys', 'send', 'source-file', 'source', 'command-prompt', 'confirm-before'].includes(name ?? '')) return deny(`tmux ${name} types or runs tmux commands the guard cannot read`);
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

/** Per tool, its options that take a value: its subcommand is the first word past them (`npm -w pkg publish`). */
const VALUED: Record<string, string[]> = {
  npm: ['-w', '--workspace', '-C', '--prefix', '--registry', '--tag', '--otp', '--access', '--userconfig', '--globalconfig', '--cache', '--loglevel', '--scope', '-p', '--package', '--include', '--omit'],
  pnpm: ['-C', '--dir', '-F', '--filter', '--filter-prod', '--workspace-dir', '--registry', '--tag', '--otp', '--access', '--reporter', '--loglevel', '--config', '--package'],
  yarn: ['--cwd', '--registry', '--tag', '--otp', '--access', '--include', '--exclude', '--from', '--since', '-j', '--jobs'],
  bun: ['--cwd', '--registry', '--tag', '--otp', '--access', '--config'],
  cargo: ['-Z', '-C', '--config', '--manifest-path', '--color', '-j', '--jobs', '-p', '--package', '--registry', '--index', '--token', '--target', '-F', '--features', '--target-dir'],
  poetry: ['-C', '--directory', '-P', '--project', '-r', '--repository', '-u', '--username', '-p', '--password', '--cert', '--client-cert'],
  uv: ['--directory', '--project', '--python', '-p', '--with', '--from', '--package', '--index', '--index-url', '--extra-index-url', '--cache-dir', '--config-file', '--color', '--env-file', '--extra', '--group'],
  pipx: ['--spec', '--python', '--pip-args', '--index-url'],
  docker: ['-H', '--host', '-c', '--context', '--config', '-l', '--log-level', '--tlscacert', '--tlscert', '--tlskey', '-f', '--file', '-p', '--project-name', '--profile', '--env-file', '--project-directory'],
  podman: ['--root', '--runroot', '--storage-driver', '--url', '-c', '--connection', '--log-level', '-f', '--file'],
  buildah: ['--root', '--runroot', '--storage-driver', '--log-level'],
  mvn: ['-f', '--file', '-s', '--settings', '-gs', '--global-settings', '-pl', '--projects', '-rf', '--resume-from', '-P', '--activate-profiles', '-T', '--threads', '-l', '--log-file', '-t', '--toolchains', '-b', '--builder', '-D'],
  gradle: ['-p', '--project-dir', '-x', '--exclude-task', '-b', '--build-file', '-c', '--settings-file', '-g', '--gradle-user-home', '-I', '--init-script', '--console', '--warning-mode', '--max-workers', '-D', '-P'],
};
VALUED.mvnw = VALUED.mvn!;
VALUED.gradlew = VALUED.gradle!;
VALUED.nerdctl = VALUED.docker!;

/** Per tool, the subcommands that run the command after them (`npm exec -- npm publish`, `pipx run twine upload`). */
const RUNNERS: Record<string, string[]> = {
  npm: ['exec', 'x'],
  pnpm: ['exec', 'dlx'],
  yarn: ['exec', 'dlx'],
  bun: ['x'],
  pipx: ['run'],
  uv: ['run'],
  poetry: ['run'],
  pdm: ['run'],
  hatch: ['run'],
  pipenv: ['run'],
  rye: ['run'],
  bundle: ['exec'],
  direnv: ['exec'],
};
/** Options of those subcommands that take a value, and those whose value is a command line for a shell. */
const RUNNER_VALUED = ['-p', '--package', '--spec', '--python', '--pip-args', '--with', '--from', '--index-url', '--env-file', '--extra', '--group'];
const RUNNER_SHELL = ['-c', '--call'];

/**
 * The command a tool runs of its arguments: `npm exec -- npm publish`, `pnpm dlx`, `yarn workspace x npm publish`,
 * `pipx run twine upload`, `uv tool run`, `python -m twine upload`, `gdb --args prog`. Null when it runs none.
 */
function runs(tool: string, args: string[]): string[] | null {
  if (/^(python|pypy)[\d.]*$|^py$/.test(tool)) return pythonModule(args);
  // A debugger runs the program after `--args` (gdb) or `--` (lldb).
  if (tool === 'gdb' || tool === 'lldb') {
    const k = args.indexOf(tool === 'gdb' ? '--args' : '--');
    return k === -1 ? null : args.slice(k + 1);
  }
  const words = plainWords(args, VALUED[tool] ?? []);
  const [sub, next] = words;
  if (sub === undefined) return null;
  const k = args.indexOf(sub);
  if (tool === 'yarn' && sub === 'workspace') return ['yarn', ...args.slice(k + 2)];
  if (tool === 'yarn' && sub === 'workspaces' && next === 'foreach') return ['yarn', ...args.slice(args.indexOf('foreach', k) + 1)];
  let rest = tool === 'uv' && sub === 'tool' && next === 'run' ? args.slice(args.indexOf('run', k) + 1) : (RUNNERS[tool] ?? []).includes(sub) ? args.slice(k + 1) : null;
  if (rest === null) return null;
  if (tool === 'direnv') rest = rest.slice(1); // the folder whose .envrc it loads
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === '--') return rest.slice(i + 1);
    const call = a.match(/^(--call)=(.*)$/s);
    if (call || RUNNER_SHELL.includes(a)) return ['sh', '-c', call ? call[2]! : (rest[i + 1] ?? '')];
    if (!a.startsWith('-')) return rest.slice(i);
    if (RUNNER_VALUED.includes(a)) i++;
  }
  return [];
}

/** `python -m twine upload …` runs twine: the module and its arguments; null for a script or `-c`. */
function pythonModule(args: string[]): string[] | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith('-') || a === '-') return null;
    if (a.startsWith('--')) continue;
    // In `-Im twine` or `-mtwine` the first of c, m, W, X takes the rest of the word, or the next one.
    const at = a.slice(1).search(/[cmWX]/);
    if (at === -1) continue;
    const attached = a.slice(at + 2);
    const value = attached || (args[i + 1] ?? '');
    if (!attached) i++;
    if (a[at + 1] === 'c') return null;
    if (a[at + 1] === 'm') return [value, ...args.slice(i + 1)];
  }
  return null;
}

/** npm's commands that change a registry, always or with one of these actions (pnpm hands them to npm; yarn has most). */
const REGISTRY: Record<string, true | string[]> = {
  publish: true,
  unpublish: true,
  deprecate: true,
  undeprecate: true,
  'dist-tag': ['add', 'rm', 'set'],
  'dist-tags': ['add', 'rm', 'set'],
  tag: ['add', 'rm', 'remove'],
  owner: ['add', 'rm', 'remove'],
  author: ['add', 'rm'],
  access: ['grant', 'revoke', 'set', 'public', 'restricted', '2fa-required', '2fa-not-required', 'edit'],
  team: ['create', 'destroy', 'add', 'rm'],
  org: ['set', 'rm'],
  token: ['create', 'revoke'],
  profile: ['set', 'enable-2fa', 'disable-2fa'],
};
/** npm takes a command by any start of its name no other command shares (`npm pub`): the shortest it takes of these. */
const NPM_ABBREVIATIONS: Record<string, number> = { publish: 2, unpublish: 3, deprecate: 3, undeprecate: 3, 'dist-tag': 3, owner: 2, author: 3, access: 2, team: 3, org: 2, token: 2, profile: 4 };

const changesRegistry = (command: string, action: string): boolean => {
  const r = Object.hasOwn(REGISTRY, command) ? REGISTRY[command] : undefined;
  return r === true || (Array.isArray(r) && r.includes(action));
};

/** Maven goals and phases that upload: deploy, a release, a staging repository, an image jib pushes. */
const mavenUploads = (w: string): boolean => w === 'deploy' || w === 'site-deploy' || w === 'jib:build' || /^(release|deploy|nexus-staging|wagon):/.test(w) || /:(deploy(-file)?|sign-and-deploy-file|push)$/.test(w);
/** Gradle tasks that upload (`publish`, `:lib:publishAllPublicationsToX`, an abbreviation of one), but publishToMavenLocal. */
const gradleUploads = (task: string): boolean => (/^pu/.test(task) && !/ToMavenLocal$/.test(task)) || /^(uploadArchives|artifactoryPublish|bintrayUpload|jib|closeAndRelease\w*|release\w*StagingRepository)$/.test(task);

/** Whether docker, podman or buildah pushes an image: `push`, `image push`, `compose push`, `build --push`. */
function pushesImage(words: string[], args: string[]): boolean {
  const [a = '', b = '', c = ''] = words;
  if (a === 'push' || (['image', 'manifest', 'compose'].includes(a) && b === 'push') || (a === 'buildx' && b === 'imagetools' && c === 'create')) return true;
  const builds = a === 'build' || a === 'bud' || (['buildx', 'image', 'builder'].includes(a) && ['build', 'bake'].includes(b));
  return builds && args.some((x) => x === '--push' || /type=registry|push=true/.test(x));
}

/** Whether a command publishes a package or an image, or changes one in its registry: a registry the sandbox lets a command reach takes uploads too. */
function publishes(tool: string, args: string[]): boolean {
  const words = plainWords(args, VALUED[tool] ?? []);
  const [first = '', second = '', third = ''] = words;
  switch (tool) {
    case 'npm': {
      const command = Object.keys(NPM_ABBREVIATIONS).find((c) => c === first || (first.length >= NPM_ABBREVIATIONS[c]! && c.startsWith(first)));
      return changesRegistry(command ?? first, second);
    }
    case 'pnpm':
    case 'bun':
      return changesRegistry(first, second);
    case 'yarn':
      return first === 'npm' ? changesRegistry(second, third) : changesRegistry(first, second);
    case 'cargo': {
      const [sub] = words.filter((w) => !w.startsWith('+')); // +nightly
      return sub === 'publish' || sub === 'yank' || (sub === 'owner' && args.some((a) => /^(-a|--add|-r|--remove)(=|$)/.test(a)));
    }
    case 'poetry':
    case 'flit':
    case 'hatch':
    case 'uv':
    case 'pdm':
    case 'deno':
    case 'jsr':
      return first === 'publish';
    case 'vsce':
    case 'ovsx':
      return first === 'publish' || first === 'unpublish';
    case 'twine':
      return first === 'upload' || first === 'register';
    case 'gem':
      return first === 'push' || first === 'yank' || (first === 'owner' && args.some((a) => /^(-a|--add|-r|--remove)(=|$)/.test(a)));
    case 'dotnet':
      return first === 'nuget' && (second === 'push' || second === 'delete');
    case 'nuget':
      return first === 'push' || first === 'delete';
    case 'mvn':
    case 'mvnw':
      return words.some(mavenUploads);
    case 'gradle':
    case 'gradlew':
      return words.some((w) => gradleUploads(w.split(':').pop()!));
    case 'docker':
    case 'podman':
    case 'buildah':
    case 'nerdctl':
      return pushesImage(words, args);
    case 'docker-compose':
    case 'helm':
      return first === 'push';
    case 'pod':
      return first === 'trunk' && ['push', 'delete', 'deprecate'].includes(second);
    default:
      return false;
  }
}

/** Tests that narrow what `find` matches. */
const FIND_TESTS = new Set(['-name', '-iname', '-path', '-ipath', '-wholename', '-regex', '-iregex', '-type', '-newer', '-mtime', '-mmin', '-atime', '-ctime', '-size', '-empty', '-user', '-perm']);

/** Of a repository, what a find from its root must not match to delete: git's metadata and what keeps it a repository. */
const GIT_NAMES = ['.git', 'config', 'HEAD', 'index', 'objects', 'refs', 'hooks', 'packed-refs'];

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

/**
 * Whether a find from root matches only by -name or -path patterns that fit nothing of git's there (`-name
 * node_modules`, `-path '*.pyc'`), with no `!` or `-o` to turn them around.
 */
function sparesGit(args: string[], root: string): boolean {
  if (args.some((a) => ['!', '-not', '-o', '-or', ',', '-regex', '-iregex', '-lname', '-ilname'].includes(a))) return false;
  const gitPaths = GIT_NAMES.map((n) => `${root.replace(/\/+$/, '')}/.git${n === '.git' ? '' : `/${n}`}`);
  const tests = [
    ...optionValues(args, ['-name']).map((p) => ({ p, caseless: false, samples: GIT_NAMES })),
    ...optionValues(args, ['-iname']).map((p) => ({ p, caseless: true, samples: GIT_NAMES })),
    ...optionValues(args, ['-path', '-wholename']).map((p) => ({ p, caseless: false, samples: gitPaths })),
    ...optionValues(args, ['-ipath', '-iwholename']).map((p) => ({ p, caseless: true, samples: gitPaths })),
  ];
  return tests.length > 0 && tests.every(({ p, caseless, samples }) => !samples.some((s) => globMatches({ pattern: p, name: s, caseless })));
}

interface GlobMatchesArgs {
  pattern: string;
  name: string;
  caseless: boolean;
}

/** Whether a pattern of find's (`*`, `?`, `[…]`, a `\` escape; `*` also matches `/`) matches a name. */
function globMatches({ pattern, name, caseless }: GlobMatchesArgs): boolean {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    const close = c === '[' ? pattern.indexOf(']', i + 2) : -1;
    if (c === '*') re += '.*';
    else if (c === '?') re += '.';
    else if (close !== -1) {
      re += `[${pattern.slice(i + 1, close).replace(/^!/, '^').replace(/[\\\]]/g, '\\$&')}]`;
      i = close;
    } else re += (c === '\\' ? (pattern[++i] ?? '') : c).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  }
  try {
    return new RegExp(`^${re}$`, caseless || CASELESS ? 'is' : 's').test(name);
  } catch {
    return true;
  }
}

/** Whether rm's options delete folders with what is in them. */
function recursive(args: string[]): boolean {
  const flags = flagSet(args);
  return flags.has('-r') || flags.has('-R') || flags.has('--recursive');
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
