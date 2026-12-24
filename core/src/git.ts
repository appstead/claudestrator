// Git for the orchestrator: async everywhere (gates and fetches take seconds, the extension host must stay
// responsive), with every read degrading to a safe answer when git fails. What has not been committed has none ("nothing"
// would lose it), so `dirty` fails instead.
import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';
import { EngineError } from './errors';
import { exists, ownTemp } from './files';
import { ORCH_DIR, type StateLayout } from './state';
import { branchName, sharedBranch } from './machine';
import { cutPatch } from './patch';
import type { Config, TaskState } from './types';
import type { BlockedRepo as Blocked, ChangedFile, FilePatch } from './wire';

/** The environment child processes get. Set once by the extension (login-shell PATH etc.). */
let childEnv: NodeJS.ProcessEnv = { ...process.env };
function setChildEnv(env: NodeJS.ProcessEnv): void {
  childEnv = env;
}
const getChildEnv = (): NodeJS.ProcessEnv => childEnv;

/**
 * What an npm shim on Windows (`claude.cmd`) really runs. Node refuses to spawn a `.cmd` without a shell, and a shell
 * would mangle arguments such as a multi-line system prompt, so the probe reads the shim and child processes start
 * its target directly.
 */
const shims = new Map<string, { file: string; args: string[] }>();
function setShim(command: string, target: { file: string; args: string[] }): void {
  shims.set(command, target);
}

/** The file to spawn and its arguments: a shim's target, else the command as it is. */
function launch(command: string, args: readonly string[]): [string, string[]] {
  const shim = shims.get(command);
  return shim ? [shim.file, [...shim.args, ...args]] : [command, [...args]];
}

interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

interface ExecOptions {
  cwd?: string | undefined;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv | undefined;
  input?: string | undefined;
  /** The most of its output read; MAX_OUTPUT unless a caller needs less. */
  maxBytes?: number | undefined;
  /** Stops the command (a Stop of its task): it ends with code 130. */
  signal?: AbortSignal | undefined;
}

/** How long git gets for what moves a whole repository: a fetch, a worktree's checkout, a push. */
const SLOW_GIT_MS = 10 * 60000;

/** The most a command's output is read into memory; more is cut, and the result says so (code 125). */
const MAX_OUTPUT = 64 * 1024 * 1024;

/** How long a command that ended may go without output before what still holds its output open is not waited for. */
const DRAIN_MS = 500;

/**
 * Stops a command and what it started (the ssh under a `git fetch`, a hook's children): its whole process group, as
 * killing the process ends only the process itself. A group is made by `detached`, so not on Windows.
 */
function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined || process.platform === 'win32') return;
  try {
    process.kill(-pid, signal);
  } catch {
    // already gone
  }
}

/** Never rejects: `{ code, stdout, stderr }`, code 127 when the binary is missing, 124 on timeout, 125 when cut, 130 when stopped. */
function exec(cmd: string, args: readonly string[], { cwd, timeoutMs = 60000, env, input, maxBytes = MAX_OUTPUT, signal }: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolve) => {
    if (signal && signal.aborted) return resolve({ code: 130, stdout: '', stderr: `${cmd}: stopped` });
    const [file, argv] = launch(cmd, args);
    let stdout = '';
    let stderr = '';
    let overflow = false;
    let timedOut = false;
    let stopped = false;
    let child: ReturnType<typeof spawn>;
    try {
      // Its own group, so a timeout or a Stop ends what it started too, not only the process.
      child = spawn(file, argv, { cwd, env: env || childEnv, detached: process.platform !== 'win32', stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      return resolve({ code: 127, stdout: '', stderr: `${cmd}: ${(e as Error).message}` });
    }
    const stop = (): void => {
      killGroup(child.pid, 'SIGKILL');
      child.kill('SIGKILL'); // where there is no group
    };
    let exited: { code: number | null } | null = null;
    let drain: NodeJS.Timeout | undefined;
    const take = (into: 'stdout' | 'stderr') => (chunk: string): void => {
      if (exited && !timedOut && !stopped && !overflow) drainAfter(exited.code);
      if (overflow) return;
      const text = into === 'stdout' ? stdout + chunk : stderr + chunk;
      if (text.length > maxBytes) {
        overflow = true;
        stop();
      }
      if (into === 'stdout') stdout = text.slice(0, maxBytes);
      else stderr = text.slice(0, maxBytes);
    };
    child.stdout!.setEncoding('utf8').on('data', take('stdout'));
    child.stderr!.setEncoding('utf8').on('data', take('stderr'));
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    const onAbort = (): void => {
      stopped = true;
      stop();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    let done = false;
    const finish = (code: number | null, note: string): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(drain);
      signal?.removeEventListener('abort', onAbort);
      const status = stopped ? 130 : overflow ? 125 : timedOut ? 124 : (code ?? 1);
      const why = stopped ? `\n${cmd}: stopped` : overflow ? `\n${cmd}: its output passed ${maxBytes} bytes and was cut there` : timedOut ? `\nkilled after ${Math.round(timeoutMs / 1000)}s` : '';
      resolve({ code: status, stdout, stderr: `${stderr}${note}${why}` });
    };
    child.on('error', (e) => finish(127, (e as NodeJS.ErrnoException).code === 'ENOENT' ? `${cmd}: not found` : `${cmd}: ${e.message}`));
    // A process of its own group the command left behind (a daemon, ssh's connection master) is out of reach of the
    // timeout and can hold the output open for good. The output is whole once the command has ended and nothing more of
    // it comes: each piece starts the wait again, and what a busy event loop has not read yet is read before the end.
    const drainAfter = (code: number | null): void => {
      clearTimeout(drain);
      const wait = (drain = setTimeout(() => {
        setImmediate(() => {
          if (done || drain !== wait) return;
          finish(code, '');
          child.stdout!.destroy();
          child.stderr!.destroy();
        });
      }, DRAIN_MS));
    };
    child.on('exit', (code) => {
      exited = { code };
      drainAfter(code);
    });
    child.on('close', (code) => finish(code, ''));
    if (input !== undefined && child.stdin) {
      child.stdin.on('error', () => {}); // a git that exits before reading it all
      child.stdin.end(input);
    }
  });
}

/** The git commands that talk to a remote, and so may ask for a password or a host key. */
const NETWORK_GIT = new Set(['fetch', 'push', 'pull', 'ls-remote', 'clone']);

/** The git command in these arguments: the first word that is not an option (nor the value of `-c`). */
function gitSubcommand(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '-c' || a === '-C') i++;
    else if (!a.startsWith('-')) return a;
  }
  return undefined;
}

/**
 * What keeps a git that talks to a remote from waiting for a person who is not there (a password prompt, an ssh
 * host-key or passphrase question on a terminal nobody sees): the command fails at once instead, and its timeout is
 * for a slow network only. `ssh` gets `-o BatchMode=yes` appended to the ssh command the user already has
 * (`GIT_SSH_COMMAND` in the environment, else `core.sshCommand` as git reads it: `sshCommand`), so a key or a jump host
 * they set stays. A user's `GIT_SSH` program is left alone: it is not an ssh command line.
 */
function nonInteractiveGit({ env, sshCommand }: { env: NodeJS.ProcessEnv; sshCommand: string | undefined }): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: '0' };
  const ssh = env.GIT_SSH_COMMAND || sshCommand || (env.GIT_SSH ? undefined : 'ssh');
  if (ssh !== undefined && !/\bBatchMode\b/i.test(ssh)) out.GIT_SSH_COMMAND = `${ssh} -o BatchMode=yes`;
  return out;
}

/**
 * What Claudestrator's own git calls run with. They run on your machine, outside the sandbox, with your credentials,
 * so they run no hook and no fsmonitor: husky's `core.hooksPath` points into the working tree, which agents and checks
 * write, and `git switch` would run a post-checkout left there. The repo's hooks run in the sandbox instead: the
 * commit's through `git commit` there, pre-push on its own (`Engine.prePush`).
 */
const HOST_GIT = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false'];

/**
 * The paths of a `-z` listing. Without `-z` git quotes a path with characters outside ASCII (`"src/\320\272…"`), and a
 * check's `when: src/` or the diff of a new file would miss it.
 */
const paths = (stdout: string): string[] => stdout.split('\0').filter(Boolean);

const FILE_STATE: Readonly<Record<string, ChangedFile['state']>> = { A: 'new', C: 'new', D: 'deleted', R: 'renamed' };

/** `git diff --name-status -z` and `--numstat -z` of the same commits, as one list. */
function filesOf(names: string, counts: string): ChangedFile[] {
  const lines = new Map<string, [number | null, number | null]>();
  const nums = counts.split('\0');
  for (let i = 0; i < nums.length; i++) {
    const [added, removed, file] = nums[i]!.split('\t');
    if (removed === undefined) continue;
    // A renamed file's two names follow its counts, each on its own.
    const name = file || nums[(i += 2)]!;
    lines.set(name, added === '-' ? [null, null] : [Number(added), Number(removed)]);
  }
  const out: ChangedFile[] = [];
  const parts = names.split('\0');
  for (let i = 0; i + 1 < parts.length; i++) {
    const kind = parts[i]![0]!;
    const from = kind === 'R' || kind === 'C' ? parts[++i] : undefined;
    const path = parts[++i]!;
    const [added, removed] = lines.get(path) ?? [null, null];
    out.push({ path, state: FILE_STATE[kind] ?? 'changed', ...(kind === 'R' && from && { from }), added, removed });
  }
  return out;
}

/**
 * Submodules are not the task's: an agent commits nothing, so it never moves one, and a submodule at another commit
 * than the branch says is the checkout's (origin moved it; you have not updated it). Counting it would commit it back.
 */
const NO_SUBMODULES = '--ignore-submodules=all';

/** The key under `branch.<name>` in the repo's git config that names the task a branch was made for. */
const OWNER_KEY = 'claudestratorTask';

/** A dotenv file that shows what to set, not the values: `.env.example`, `.env.sample`. */
const DOTENV_TEMPLATE = /\.env\.(example|sample|template|dist|defaults?)$/i;

/**
 * A patch as the files really are: an attribute (`-diff`, `binary`, a textconv driver) a change set in `.gitattributes`
 * would otherwise show a file as "Binary files differ", or as a driver's rendering, to the reviewer and the secret scan.
 */
const AS_TEXT = ['--text', '--no-textconv', '--no-ext-diff'];

// Machine state and config of the orchestrator never count as the user's changes.
const OWN = [`${ORCH_DIR}/`, '.claudestrator/'];
const isOwn = (file: string): boolean => OWN.some((p) => file === p.slice(0, -1) || file.startsWith(p));
const EXCLUDE = OWN.map((p) => `:(exclude)${p.slice(0, -1)}`);
/**
 * The same for `git add`, as patterns that name no folder outright: it takes a pathspec that does, an excluding one too,
 * for a request to add the folder, and exits 1 over one `.gitignore` holds although it staged the rest.
 */
const EXCLUDE_FROM_ADD = OWN.flatMap((p) => [`:(exclude)[.]${p.slice(1, -1)}`, `:(exclude)[.]${p.slice(1)}*`]);

/** The folder Claude Code stages its atomic writes in, made in a `.claude/` folder. */
const WRITE_STAGING = '.cc-writes';

/** Of what `git ls-files --directory` lists, the `.cc-writes/` folders, relative and without the slash. */
function writeStagingDirs(listed: readonly string[]): string[] {
  return listed.filter((e) => /(^|\/)\.cc-writes\/$/.test(e)).map((e) => e.slice(0, -1));
}

class GitRepo {
  dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  async git(...args: string[]): Promise<ExecResult> {
    return this.gitWith({}, ...args);
  }

  /** `git(...)` with more in its environment, text on its stdin, longer than two minutes to run, or a Stop that ends it. */
  async gitWith({ env, input, timeoutMs = 120000, signal }: { env?: NodeJS.ProcessEnv; input?: string; timeoutMs?: number; signal?: AbortSignal | undefined }, ...args: string[]): Promise<ExecResult> {
    const base = { ...childEnv, ...env };
    const network = NETWORK_GIT.has(gitSubcommand(args) ?? '');
    const sshCommand = network && !base.GIT_SSH_COMMAND && !base.GIT_SSH ? (await exec('git', [...HOST_GIT, '-C', this.dir, 'config', '--get', 'core.sshCommand'], { timeoutMs: 10000 })).stdout.trim() || undefined : undefined;
    return exec('git', [...HOST_GIT, '-C', this.dir, ...args], { cwd: (await exists(this.dir)) ? this.dir : undefined, timeoutMs, signal, env: { ...base, GIT_TERMINAL_PROMPT: '0', ...(network && nonInteractiveGit({ env: base, sshCommand })) }, ...(input !== undefined && { input }) });
  }

  /**
   * Whether this checkout keeps files in Git LFS: its attributes name the lfs filter, or its pre-push hook runs git lfs.
   * Their upload needs your credentials and the LFS server, which the sandboxed pre-push hook has neither of.
   */
  async usesLfs(): Promise<boolean> {
    const attributes = await fs.promises.readFile(path.join(this.dir, '.gitattributes'), 'utf8').catch(() => '');
    if (/filter=lfs/.test(attributes)) return true;
    const hooks = await this.hooksDir();
    const hook = hooks ? await fs.promises.readFile(path.join(hooks, 'pre-push'), 'utf8').catch(() => '') : '';
    return /git[ -]lfs/.test(hook);
  }

  /**
   * Whether the checkout's `.lfsconfig`, as Git LFS reads it (from the working tree first, ignored by git or not, a link
   * followed), is not the base's: one an agent wrote could send the files somewhere else, and a diff need not show it.
   */
  async lfsConfigChanged(base: string): Promise<boolean> {
    const file = path.join(this.dir, '.lfsconfig');
    const st = await fs.promises.lstat(file).catch(() => null);
    if (st && !st.isFile()) return true;
    const here = st ? await fs.promises.readFile(file, 'utf8') : null;
    for (const ref of [`origin/${base}`, base]) {
      if ((await this.git('rev-parse', '--verify', '--quiet', `${ref}^{commit}`)).code !== 0) continue;
      const there = await this.git('show', `${ref}:.lfsconfig`);
      return here !== (there.code === 0 ? there.stdout : null);
    }
    return here !== null;
  }

  /** Whether a commit (HEAD, or a branch's tip) carries a signature (gpg, ssh or x509): git writes it as its gpgsig header. */
  async headSigned(ref = 'HEAD'): Promise<boolean> {
    const r = await this.git('cat-file', 'commit', ref);
    return r.code === 0 && /^gpgsig(-sha256)? /m.test(r.stdout.split('\n\n')[0] ?? '');
  }

  /** The folder git runs this checkout's hooks from (`core.hooksPath`, else `.git/hooks`), absolute; null outside a repo. */
  async hooksDir(): Promise<string | null> {
    // Asked without HOST_GIT, whose hooksPath would answer for itself.
    const r = await exec('git', ['-c', 'core.fsmonitor=false', '-C', this.dir, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks'], { cwd: (await exists(this.dir)) ? this.dir : undefined, timeoutMs: 120000 });
    return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
  }

  async isRepo(): Promise<boolean> {
    if (!(await exists(this.dir))) return false;
    return (await this.git('rev-parse', '--is-inside-work-tree')).stdout.trim() === 'true';
  }

  async branch(): Promise<string | null> {
    const r = await this.git('rev-parse', '--abbrev-ref', 'HEAD');
    return r.code === 0 ? r.stdout.trim() : null;
  }

  /**
   * Removes the empty folders Claude Code leaves for its atomic writes: `.cc-writes`, which it makes in the `.claude/` of
   * each folder a session starts or `cd`s into (and again before its next sandboxed command). Git ignores them, but a
   * check that lists folders from disk, such as a pre-commit hook mapping the modules, takes one for the repo's own. Only
   * empty ones go, with a `.claude/` they leave empty: what an agent wrote stays. Returns what it removed, relative.
   */
  async removeWriteStaging(): Promise<string[]> {
    // Every `.cc-writes/` outside git, in new folders too; folders the repo ignores (node_modules) are not walked.
    const listed = paths((await this.git('ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--exclude', WRITE_STAGING, '--directory')).stdout);
    const removed: string[] = [];
    for (const rel of writeStagingDirs(listed)) {
      try {
        // rmdir removes only an empty folder: one with a file in it stays.
        await fs.promises.rmdir(path.join(this.dir, rel));
      } catch {
        continue;
      }
      const parent = path.posix.dirname(rel);
      const gone = path.posix.basename(parent) === '.claude' && (await fs.promises.rmdir(path.join(this.dir, parent)).then(() => true, () => false));
      removed.push(gone ? parent : rel);
    }
    return removed;
  }

  /**
   * `git status --porcelain` lines (`XY path`): uncommitted and untracked work. Throws when git cannot tell (a broken
   * index, a timeout): taken for a clean tree, the work would be left out of the commit, or lost with its worktree.
   */
  async dirty(): Promise<string[]> {
    const r = await this.git('status', '--porcelain', '-z', NO_SUBMODULES);
    if (r.code !== 0) throw new EngineError('git_failed', `git could not say what is not committed in ${this.dir} (git status, exit ${r.code}): ${r.stderr.trim()}`);
    const entries = paths(r.stdout);
    const out: string[] = [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]!;
      // A rename or copy is followed by the path it came from.
      if (/^[RC]/.test(e)) i++;
      if (!isOwn(e.slice(3))) out.push(e);
    }
    return out;
  }

  /**
   * Whether a branch here, or the detached HEAD (`ref` HEAD), has commits nothing else holds: no other branch, no tag,
   * no branch of a remote as last fetched, and none of `known`, commits that can be had again (a pull request's head).
   */
  async hasOwnCommits(ref: string, known: readonly string[] = []): Promise<boolean> {
    const had: string[] = [];
    for (const sha of known) if ((await this.git('cat-file', '-e', `${sha}^{commit}`)).code === 0) had.push(sha);
    const r = await this.git('rev-list', '-n', '1', ref === 'HEAD' ? ref : `refs/heads/${ref}`, '--not', `--exclude=${ref}`, '--branches', '--tags', '--remotes', ...had);
    return r.code !== 0 || r.stdout.trim() !== '';
  }

  async hasBranch(name: string): Promise<boolean> {
    return (await this.git('rev-parse', '--verify', '--quiet', `refs/heads/${name}`)).code === 0;
  }

  /** Whether origin has a branch: as last fetched, else as origin says now; null when origin could not be asked. */
  async originHas(name: string): Promise<boolean | null> {
    if ((await this.git('rev-parse', '--verify', '--quiet', `refs/remotes/origin/${name}`)).code === 0) return true;
    const r = await this.gitWith({ timeoutMs: 30000 }, 'ls-remote', '--exit-code', '--heads', 'origin', name);
    return r.code === 0 ? true : r.code === 2 ? false : null;
  }

  /**
   * Origin's URL as configured, or null for a repo without one. Not as `git remote get-url` gives it: that applies
   * `url.<base>.insteadOf`, and a mirror or a rewrite to another host would hide which forge the project is on.
   */
  async originUrl(): Promise<string | null> {
    const r = await this.git('config', '--get', 'remote.origin.url');
    return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : null;
  }

  /** Where `of` (HEAD, or a branch) left the base: merge-base with origin/<base>, else with <base>, else HEAD. */
  async baseRef(base: string, of = 'HEAD'): Promise<string> {
    for (const ref of [`origin/${base}`, base]) {
      const r = await this.git('merge-base', of, ref);
      if (r.code === 0) return r.stdout.trim();
    }
    return 'HEAD';
  }

  /**
   * Where a task branch from `base` would start, and how the checkout stands against it: origin's `base` after a fetch
   * (prepareRepos branches from it), else as last fetched, else the local branch. Null outside a repository, or when
   * the repo has no such branch at all.
   */
  async startPoint(base: string): Promise<StartPoint | null> {
    if (!(await this.isRepo())) return null;
    const fetched = (await this.gitWith({ timeoutMs: 60000 }, 'fetch', '--no-tags', 'origin', base)).code === 0;
    const sha = async (ref: string): Promise<string> => (await this.git('rev-parse', '--verify', '--quiet', `${ref}^{commit}`)).stdout.trim();
    let ref = `origin/${base}`;
    let at = await sha(`refs/remotes/origin/${base}`);
    if (!at) {
      ref = base;
      at = await sha(`refs/heads/${base}`);
    }
    return at ? this.standing({ ref, sha: at, fetched }) : null;
  }

  /** How the checkout stands against where a task branch starts. */
  async standing({ ref, sha: at, fetched }: Pick<StartPoint, 'ref' | 'sha' | 'fetched'>): Promise<StartPoint> {
    const head = (await this.git('rev-parse', '--verify', '--quiet', 'HEAD^{commit}')).stdout.trim();
    const counts = head ? (await this.git('rev-list', '--left-right', '--count', `${at}...${head}`)).stdout.trim().split(/\s+/).map(Number) : [];
    return { ref, sha: at, fetched, branch: await this.branch(), head: head || null, behind: counts[0] || 0, ahead: counts[1] || 0, dirty: (await this.dirty()).length };
  }

  async untracked(): Promise<string[]> {
    return paths((await this.git('ls-files', '-z', '--others', '--exclude-standard')).stdout).filter((f) => !isOwn(f));
  }

  /** Files changed since the base, committed or not, plus untracked ones. */
  async changedFiles(base: string): Promise<string[]> {
    const tracked = paths((await this.git('diff', '--name-only', '-z', NO_SUBMODULES, await this.baseRef(base))).stdout).filter((f) => !isOwn(f));
    return [...new Set([...tracked, ...(await this.untracked())])].sort();
  }

  /**
   * Files a branch changes against the base, committed ones only: what pushing that branch publishes, whatever is
   * checked out at the moment. `branch...base` diffs from their merge-base.
   */
  async branchChanges(base: string, branch: string): Promise<string[]> {
    for (const ref of [`origin/${base}`, base]) {
      const r = await this.git('diff', '--name-only', '-z', `${ref}...${branch}`);
      if (r.code === 0) return paths(r.stdout).filter((f) => !isOwn(f));
    }
    return [];
  }

  /** The files a range of commits changes, with the lines each adds and removes. */
  async filesIn(range: string): Promise<ChangedFile[]> {
    const run = (what: string) => this.git('--no-pager', 'diff', what, '-z', '-M', '--no-ext-diff', range);
    const [names, counts] = await Promise.all([run('--name-status'), run('--numstat')]);
    return filesOf(names.stdout, counts.stdout).filter((f) => !isOwn(f.path));
  }

  /** What a range of commits changes in one file, as a patch. */
  async filePatch(range: string, { path: file, from }: Pick<ChangedFile, 'path' | 'from'>): Promise<FilePatch> {
    const { stdout } = await this.gitWith({ env: { GIT_LITERAL_PATHSPECS: '1' } }, '--no-pager', 'diff', '-M', '--no-textconv', '--no-ext-diff', '--no-color', range, '--', file, ...(from ? [from] : []));
    return cutPatch(stdout);
  }

  /**
   * The checkout's changes against the base, as a stat and a patch, untracked files included as additions. One cut for
   * size says so, so a reviewer never takes it for whole.
   */
  async diff(base: string): Promise<string> {
    return this.diffAgainst(await this.baseRef(base));
  }

  /** What is not committed: the changes to tracked files and the new ones, as a stat and a patch (what a save would commit). */
  async unsaved(): Promise<string> {
    return this.diffAgainst('HEAD');
  }

  /**
   * The checkout's changes from a commit, untracked files included as additions, as a patch alone: what a pull
   * request's review reads once a fix round changed it, and places its comments by.
   */
  async patchFrom(ref: string): Promise<string> {
    return this.diffAgainst(ref, { stat: false });
  }

  private async diffAgainst(ref: string, { stat = true }: { stat?: boolean } = {}): Promise<string> {
    const untracked = await this.untracked();
    // Untracked files are marked intent-to-add in a copy of the index, which the checkout's own never sees: one
    // `git diff` then shows them as new files, where a `git diff --no-index` per file took a process each.
    const tmp = untracked.length ? await ownTemp('index-') : null;
    try {
      let env: NodeJS.ProcessEnv = {};
      if (tmp) {
        const index = path.join(tmp, 'index');
        const own = (await this.git('rev-parse', '--path-format=absolute', '--git-path', 'index')).stdout.trim();
        await fs.promises.copyFile(own, index).catch(() => undefined); // no index yet: git starts an empty one
        env = { GIT_INDEX_FILE: index };
        await this.gitWith({ env, input: untracked.join('\0') }, 'add', '--intent-to-add', '--pathspec-from-file=-', '--pathspec-file-nul');
      }
      const runs = [...(stat ? [await this.gitWith({ env }, '--no-pager', 'diff', NO_SUBMODULES, '--stat', ref, '--', '.', ...EXCLUDE)] : []), await this.gitWith({ env }, '--no-pager', 'diff', NO_SUBMODULES, ...AS_TEXT, '--no-color', ref, '--', '.', ...EXCLUDE)];
      const cut = runs.some((r) => r.code === 125);
      return [...runs.map((r) => r.stdout), cut ? `[this diff is larger than ${MAX_OUTPUT / 1024 / 1024} MB and was cut: review the rest with git diff in the repo, file by file]` : ''].filter((p) => p.trim()).join('\n');
    } finally {
      if (tmp) await fs.promises.rm(tmp, { recursive: true, force: true });
    }
  }

  /**
   * The checkout's dotenv files that hold values (`.env`, `.env.local`, `.env.production`, `.envrc`; not
   * `.env.example`), absolute: tracked, new or git-ignored, in any folder. One git call, however big the repo.
   */
  async envFiles(): Promise<string[]> {
    const r = await this.git('ls-files', '-z', '--cached', '--others', '--', ':(glob)**/.env', ':(glob)**/.env.*', ':(glob)**/.envrc');
    return [...new Set(paths(r.stdout))].filter((f) => !DOTENV_TEMPLATE.test(f)).map((f) => path.join(this.dir, f));
  }

  /** Where git keeps this checkout's metadata: its own folder and, for a worktree, the repository's shared one. */
  async gitDirs(): Promise<string[]> {
    const r = await this.git('rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir');
    return r.code === 0 ? [...new Set(r.stdout.split('\n').map((l) => l.trim()).filter(Boolean))] : [path.join(this.dir, '.git')];
  }

  /**
   * Stages everything except the orchestrator's own folders and the submodules' pointers, which stay as the branch has
   * them. A result that is not 0 means the index does not hold the changes: nothing may be committed from it.
   */
  async addAll(): Promise<ExecResult> {
    const r = await this.git('add', '-A', '--', '.', ...EXCLUDE_FROM_ADD);
    if (r.code !== 0) return r;
    const submodules = (await this.git('ls-tree', '-r', '-z', '--full-tree', 'HEAD')).stdout
      .split('\0')
      .filter((e) => e.startsWith('160000 commit '))
      .map((e) => e.slice(e.indexOf('\t') + 1));
    return submodules.length ? this.gitWith({ input: submodules.join('\0') }, 'reset', '-q', '--pathspec-from-file=-', '--pathspec-file-nul') : r;
  }

  async aheadBehind(base: string): Promise<{ ahead: number | undefined; behind: number | undefined } | null> {
    const r = await this.git('rev-list', '--left-right', '--count', `origin/${base}...HEAD`);
    if (r.code !== 0) return null;
    const [behind, ahead] = r.stdout.trim().split(/\s+/).map(Number);
    return { ahead, behind };
  }

  async lastCommit(): Promise<{ hash: string | undefined; subject: string | undefined; when: string | undefined } | null> {
    const r = await this.git('log', '-1', '--format=%h%x09%s%x09%cr');
    if (r.code !== 0 || !r.stdout.trim()) return null;
    const [hash, subject, when] = r.stdout.trim().split('\t');
    return { hash, subject, when };
  }
}

/**
 * The branch checked out where `dir` is, for the Bash guard, which decides inside a tool call: read from git's HEAD
 * file (a worktree's `.git` file points to its own), so no git process runs for it.
 * `HEAD` when detached, as `git rev-parse --abbrev-ref HEAD` says; null outside a repository.
 */
async function branchAt(dir: string): Promise<string | null> {
  for (let cur = path.resolve(dir); ; cur = path.dirname(cur)) {
    const dotGit = path.join(cur, '.git');
    let gitDir: string | null = null;
    try {
      const st = await fs.promises.stat(dotGit);
      gitDir = st.isFile() ? path.resolve(cur, ((await fs.promises.readFile(dotGit, 'utf8')).match(/^gitdir:\s*(.+)$/m) || [])[1]?.trim() ?? '') : dotGit;
    } catch {
      // not here
    }
    if (gitDir) {
      try {
        const head = (await fs.promises.readFile(path.join(gitDir, 'HEAD'), 'utf8')).trim();
        return (head.match(/^ref:\s*refs\/heads\/(.+)$/) || [])[1] ?? 'HEAD';
      } catch {
        return null;
      }
    }
    if (path.dirname(cur) === cur) return null;
  }
}

/**
 * Where a task branch would start (`ref` at `sha`) and how the checkout stands against it: on `branch` at `head`,
 * `ahead` commits it does not have, `behind` it lacks, `dirty` files uncommitted. `fetched`: origin was asked just now.
 */
interface StartPoint {
  ref: string;
  sha: string;
  fetched: boolean;
  branch: string | null;
  head: string | null;
  ahead: number;
  behind: number;
  dirty: number;
}

/** Whether the checkout is the start point as it is: same commit, nothing uncommitted. */
const atStart = (p: StartPoint): boolean => p.head === p.sha && p.dirty === 0;

/**
 * A repo of a task: where its checkout is, where the task works, what its changes are measured from (`base`: the base
 * branch, or the commit the task joined a shared branch at) and the branch its PR goes into (`target`).
 */
interface TaskRepo {
  name: string;
  checkout: string;
  dir: string;
  base: string;
  target: string;
  git: GitRepo;
}

type RepoLookup = Pick<Config, 'repos' | 'baseBranch'>;

interface TaskReposArgs {
  workspace: string;
  /** Where the task's worktrees are. */
  layout: StateLayout;
  state: TaskState;
  config: RepoLookup | null | undefined;
  names: string[];
}

/** Where a repo's own checkout is: its configured path, else `<workspace>/<name>`. */
function repoCheckout({ workspace, config, name }: { workspace: string; config: RepoLookup | null | undefined; name: string }): string {
  const r = config && config.repos[name];
  return path.resolve(workspace, (r && r.path) || name);
}

/**
 * Where each repo of a task lives, and the base its branch starts from: the plan's for that repo, else the config's.
 * Repos missing from the config sit at `<workspace>/<name>` on the default base.
 */
function taskRepos({ workspace, layout, state, config, names }: TaskReposArgs): TaskRepo[] {
  return names.map((name) => {
    const r = config && config.repos[name];
    const planned = state.repos.find((x) => x.name === name);
    const checkout = repoCheckout({ workspace, config, name });
    // A pull request under review is read in a worktree at its head, whatever the git mode: your checkout stays as it is.
    const dir = state.gitMode === 'worktree' || state.source.kind === 'pr' ? layout.worktree(state.taskId, name) : checkout;
    // A pull request's fixes start at the commit its review read: what the task changed is from there.
    const pr = state.spec && state.spec.pr && state.spec.pr.repo === name ? state.spec.pr : null;
    const target = (pr && pr.headSha) || (planned && planned.baseBranch) || (r && r.baseBranch) || (config && config.baseBranch) || 'main';
    return { name, checkout, dir, base: (state.starts && state.starts[name]) || target, target, git: new GitRepo(dir) };
  });
}

/**
 * What a push of the task branch is measured from: the repo's base; for a branch the group's tasks share, the branch
 * as origin has it (its commits there are out already), else the branch its PR goes into: an earlier task may have kept
 * its commits local, and this push publishes them too.
 */
async function pushBase({ repo, state, branch }: { repo: TaskRepo; state: TaskState; branch: string }): Promise<string> {
  if (!sharedBranch(state)) return repo.base;
  return (await repo.git.git('rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`)).code === 0 ? branch : repo.target;
}

/** The linked worktree (never the main one) that has `branch` checked out. */
async function worktreeOf(g: GitRepo, branch: string): Promise<{ dir: string; locked: boolean } | null> {
  const blocks = (await g.git('worktree', 'list', '--porcelain')).stdout.split('\n\n').slice(1);
  for (const block of blocks) {
    const lines = block.split('\n');
    if (!lines.includes(`branch refs/heads/${branch}`)) continue;
    const dir = (lines.find((l) => l.startsWith('worktree ')) || '').slice('worktree '.length);
    return { dir, locked: lines.some((l) => l === 'locked' || l.startsWith('locked ')) };
  }
  return null;
}

/**
 * Where the next task goes on, on the branch its group's tasks share: nowhere yet (`new`: it starts from the base), at
 * the newer of the branch here and origin's (`behind`: the one here must move forward to it), or why it cannot.
 */
type SharedStart = { kind: 'new' } | { kind: 'at'; ref: string; sha: string; fetched: boolean; behind: boolean } | { kind: 'blocked'; problem: string };

async function sharedStart(main: GitRepo, branch: string): Promise<SharedStart> {
  const sha = async (ref: string): Promise<string> => (await main.git('rev-parse', '--verify', '--quiet', `${ref}^{commit}`)).stdout.trim();
  const ours = `refs/heads/${branch}`;
  const theirs = `refs/remotes/origin/${branch}`;
  const fetched = (await main.gitWith({ timeoutMs: SLOW_GIT_MS }, 'fetch', '--no-tags', 'origin', `+${ours}:${theirs}`)).code === 0;
  const local = await sha(ours);
  const remote = await sha(theirs);
  // Origin answered that it has no such branch: what was last fetched of it is gone.
  if (!fetched && (await main.gitWith({ timeoutMs: 30000 }, 'ls-remote', '--exit-code', '--heads', 'origin', ours)).code === 2) {
    const pushed = remote !== '' || (await main.git('config', '--get', `branch.${branch}.merge`)).stdout.trim() === ours;
    if (local && pushed) return { kind: 'blocked', problem: `origin has no ${branch} any more (its PR was merged or closed?), and the one here still has the old commits; delete it here (git branch -D ${branch}) to start it again from the base` };
    if (remote) await main.git('update-ref', '-d', theirs);
    return local ? { kind: 'at', ref: branch, sha: local, fetched: true, behind: false } : { kind: 'new' };
  }
  if (!remote) return local ? { kind: 'at', ref: branch, sha: local, fetched, behind: false } : { kind: 'new' };
  const contains = async (older: string, newer: string): Promise<boolean> => (await main.git('merge-base', '--is-ancestor', older, newer)).code === 0;
  if (local && (await contains(remote, local))) return { kind: 'at', ref: branch, sha: local, fetched, behind: false };
  if (!local || (await contains(local, remote))) return { kind: 'at', ref: `origin/${branch}`, sha: remote, fetched, behind: true };
  return { kind: 'blocked', problem: `${branch} here and on origin each have commits the other does not; bring them together (git pull --rebase on that branch), then retry` };
}

interface HeldElsewhereArgs {
  main: GitRepo;
  branch: string;
  layout: StateLayout;
  worktree: boolean;
}

/**
 * The worktree of an earlier task that still has the shared branch checked out, to be let go of (git checks a branch
 * out once); or why it may not be: it is not a task's, or has work of its own.
 */
async function heldElsewhere({ main, branch, layout, worktree }: HeldElsewhereArgs): Promise<{ dir: string } | { problem: string } | null> {
  if (worktree && (await main.branch()) === branch) return { problem: `${branch} is checked out in ${main.dir}; switch it to another branch` };
  const held = await worktreeOf(main, branch);
  if (!held) return null;
  if (!(await exists(held.dir))) {
    // Its folder is gone and git still counts it: the branch is free once git forgets it.
    await main.git('worktree', 'prune');
    return null;
  }
  const root = await fs.promises.realpath(layout.worktrees).catch(() => layout.worktrees);
  const tasks = !path.relative(root, held.dir).startsWith('..');
  if (!tasks || held.locked || (await new GitRepo(held.dir).dirty()).length) return { problem: `${branch} is checked out in ${held.dir}${tasks && !held.locked ? ', with uncommitted changes; commit or discard them' : '; switch it to another branch'}` };
  return { dir: held.dir };
}

interface PrepareResult {
  repo: string;
  dir: string;
  status: string;
  from?: string;
  note?: string;
  error?: string;
}
/** Why the task's repos could not be put on its branch. */
type PrepareErrorCode = 'no_plan' | 'repos_not_ready' | 'switch_failed';
type Prepared =
  | { ok: true; branch: string; repos: PrepareResult[]; starts?: Record<string, string> }
  | { ok: false; code: PrepareErrorCode; error: string; branch?: string; blocked?: Blocked[] };

interface PrepareReposArgs {
  workspace: string;
  layout: StateLayout;
  state: TaskState;
  config: RepoLookup | null | undefined;
  /** Whether a task is not finished: one that is lets the next of its group have the branch they share. */
  taskUnfinished?(taskId: string): Promise<boolean>;
}

/** Where a new task branch starts: origin's base after a fetch, else as last fetched, else the local branch. */
async function baseStart(main: GitRepo, base: string): Promise<{ from: string; note: { note?: string } }> {
  // A big repo or a slow network takes longer than git's usual two minutes here.
  const fetch = await main.gitWith({ timeoutMs: SLOW_GIT_MS }, 'fetch', 'origin', base);
  const fetched = fetch.code === 0;
  const from = fetched || (await main.git('rev-parse', '--verify', '--quiet', `origin/${base}`)).code === 0 ? `origin/${base}` : base;
  return { from, note: fetched ? {} : { note: `fetch failed${fetch.code === 124 ? ' (timed out)' : ''}; branched from the local ref` } };
}

/**
 * Puts every plan repo on the task branch. All-or-nothing: if any repo is not ready, nothing changes.
 * Branch mode switches the user's checkout (which must be clean); worktree mode adds a worktree per repo
 * and never touches the checkout. Idempotent. A branch the group's tasks share goes on from where the last of them left
 * it, here or on origin, and `starts` says at which commit.
 */
async function prepareRepos({ workspace, layout, state, config, taskUnfinished }: PrepareReposArgs): Promise<Prepared> {
  const branch = branchName(state);
  if (!branch) return { ok: false, code: 'no_plan', error: 'no plan yet, so no branch name; prepare repos after the plan is approved' };
  const repos = taskRepos({ workspace, layout, state, config, names: state.repos.map((r) => r.name) });
  const worktree = state.gitMode === 'worktree';
  const shared = sharedBranch(state) !== null;
  const joined = state.starts ?? {};
  /** Of the repos that join the shared branch now: where each goes on, and the earlier task's worktree that lets go of it. */
  const joins = new Map<string, Exclude<SharedStart, { kind: 'blocked' }>>();
  const held = new Map<string, string>();

  const blocked: Blocked[] = [];
  for (const { name, checkout, dir, git } of repos) {
    const main = new GitRepo(checkout);
    if (!(await main.isRepo())) {
      blocked.push({ kind: 'not_repo', repo: name, dir: checkout, problem: 'not a git repository' });
      continue;
    }
    // A branch another task made (two tasks planned the same name before either started) holds that task's work.
    const owner = (await main.git('config', '--get', `branch.${branch}.${OWNER_KEY}`)).stdout.trim();
    if (owner && owner !== state.taskId && (!shared || !taskUnfinished || (await taskUnfinished(owner)))) {
      blocked.push({ kind: 'branch_taken', repo: name, dir: checkout, problem: `the branch ${branch} holds the work of task ${owner}; ${shared ? "the group's tasks share it one after another: finish that one, or delete it" : 'plan this task again for another branch'}` });
      continue;
    }
    const here = (await git.isRepo()) && (await git.branch()) === branch;
    if (here && (!shared || joined[name])) continue;
    if (shared) {
      const start = joined[name] ? null : await sharedStart(main, branch);
      const holder = here ? null : await heldElsewhere({ main, branch, layout, worktree });
      const problem = start && start.kind === 'blocked' ? start.problem : holder && 'problem' in holder ? holder.problem : null;
      if (problem) {
        blocked.push({ kind: 'branch_taken', repo: name, dir: checkout, problem });
        continue;
      }
      if (start && start.kind !== 'blocked') joins.set(name, start);
      if (holder && 'dir' in holder) held.set(name, holder.dir);
    }
    // A folder there already is someone's: a worktree a deleted task kept for its unsaved work, say. It is never
    // removed to make room.
    if (worktree && !here) {
      if (await exists(dir)) blocked.push({ kind: 'folder_taken', repo: name, dir, problem: `${dir} is there already (a worktree an earlier task with this id kept?); remove it, or commit or save its work first` });
      continue;
    }
    const dirty = await git.dirty();
    if (dirty.length) blocked.push({ kind: 'dirty', repo: name, dir, problem: 'uncommitted changes', files: dirty.slice(0, 20) });
  }
  if (blocked.length) return { ok: false, code: 'repos_not_ready', error: 'some repos are not ready; nothing was changed', branch, blocked };

  const results: PrepareResult[] = [];
  /** What this call changed, to put back if a later repo fails: all or nothing. */
  const undo: (() => Promise<unknown>)[] = [];
  const starts: Record<string, string> = {};
  for (const { name, checkout, dir, base, git } of repos) {
    const join = joins.get(name);
    const main = new GitRepo(checkout);
    const ownerKey = `branch.${branch}.${OWNER_KEY}`;
    // The shared branch is this task's now, and the commit it is at is where the task's own work starts.
    const takeBranch = async (): Promise<void> => {
      const before = (await main.git('config', '--get', ownerKey)).stdout.trim();
      undo.push(() => (before ? main.git('config', ownerKey, before) : main.git('config', '--unset', ownerKey)));
      await main.git('config', ownerKey, state.taskId);
      if (join) starts[name] = (await git.git('rev-parse', 'HEAD')).stdout.trim();
    };
    const forward = (): Promise<ExecResult> => git.git('merge', '--ff-only', `refs/remotes/origin/${branch}`);
    if ((await git.isRepo()) && (await git.branch()) === branch) {
      const r = join && join.kind === 'at' && join.behind ? await forward() : null;
      if (r && r.code !== 0) {
        results.push({ repo: name, dir, status: 'failed', error: r.stderr.trim() });
        break;
      }
      if (join) await takeBranch();
      results.push({ repo: name, dir, status: 'ready' });
      continue;
    }
    const { from, note } = join && join.kind === 'at' ? { from: join.ref, note: {} } : joined[name] ? { from: joined[name], note: {} } : await baseStart(main, base);
    const holder = held.get(name);
    if (holder) {
      const freed = await new GitRepo(holder).git('switch', '--detach');
      if (freed.code === 0) undo.push(() => new GitRepo(holder).git('switch', branch));
    }
    const had = await main.hasBranch(branch);
    const dropBranch = (): Promise<unknown> => (had ? Promise.resolve() : main.git('branch', '-D', branch));
    let r: ExecResult;
    if (worktree) {
      await fs.promises.mkdir(path.dirname(dir), { recursive: true });
      // Checked above; one that appeared since is not this call's to remove either.
      if (await exists(dir)) {
        results.push({ repo: name, dir, status: 'failed', error: `${dir} is there already` });
        break;
      }
      r = had ? await main.gitWith({ timeoutMs: SLOW_GIT_MS }, 'worktree', 'add', dir, branch) : await main.gitWith({ timeoutMs: SLOW_GIT_MS }, 'worktree', 'add', '-b', branch, dir, from);
      // A worktree half made (a timeout on a big repo) would make the next try fail with "already exists". The folder
      // was not there before this call, so what is in it now is that half-made worktree and nothing of yours.
      const removeWorktree = async (): Promise<void> => {
        await main.git('worktree', 'remove', '--force', dir);
        await fs.promises.rm(dir, { recursive: true, force: true });
        await main.git('worktree', 'prune');
      };
      if (r.code === 0) undo.push(async () => (await removeWorktree(), dropBranch()));
      else await removeWorktree();
    } else {
      // Where the checkout was: its branch, or the commit of a detached HEAD.
      const previous = await main.branch();
      const back = previous === 'HEAD' ? ['--detach', (await main.git('rev-parse', 'HEAD')).stdout.trim()] : previous ? [previous] : null;
      r = had ? await main.git('switch', branch) : await main.git('switch', '-c', branch, from);
      if (r.code === 0 && back) undo.push(async () => (await main.git('switch', ...back), dropBranch()));
    }
    if (r.code === 0 && had && join && join.kind === 'at' && join.behind) r = await forward();
    // The branch says which task it is for; `git branch -D` (the undo) removes this with it.
    if (r.code === 0 && shared) await takeBranch();
    else if (r.code === 0 && !had) await main.git('config', `branch.${branch}.${OWNER_KEY}`, state.taskId);
    results.push(r.code !== 0 ? { repo: name, dir, status: 'failed', error: r.stderr.trim() } : had && !worktree ? { repo: name, dir, status: 'switched' } : { repo: name, dir, status: 'created', from, ...note });
    if (r.code !== 0) break;
  }
  const failed = results.filter((r) => r.status === 'failed');
  if (failed.length) {
    for (const step of undo.reverse()) await step();
    return { ok: false, code: 'switch_failed', error: `${failed.map((f) => `${f.repo}: ${f.error}`).join('\n')}\nThe repos prepared before it were put back as they were.`, branch };
  }
  return { ok: true, branch, repos: results, ...(Object.keys(starts).length && { starts }) };
}

/**
 * The combined diff of a task's repos against their bases, untracked files included: what a reviewer reads.
 * `empty` is true when no repo has a changed file: there is nothing to review.
 */
async function taskDiff(repos: TaskRepo[]): Promise<{ text: string; empty: boolean; repos: { repo: string; files: number; branch: string | null }[] }> {
  const parts: string[] = [];
  const stats: { repo: string; files: number; branch: string | null }[] = [];
  for (const { name, git, base } of repos) {
    if (!(await git.isRepo())) {
      parts.push(`################ ${name}: not a git repository`);
      continue;
    }
    const branch = await git.branch();
    stats.push({ repo: name, files: (await git.changedFiles(base)).length, branch });
    parts.push(`################ ${name} (${branch} vs ${base})\n${await git.diff(base)}`);
  }
  return { text: `${parts.join('\n\n')}\n`, empty: stats.length > 0 && stats.every((r) => r.files === 0), repos: stats };
}

interface HeldWorkArgs {
  git: GitRepo;
  /** The branch it may have checked out, null for none; left out, any will do: the branch keeps its commits. */
  branch?: string | null;
  /** Commits that can be had again: a pull request's head. */
  known?: readonly string[];
}

/**
 * What removing a task's worktree would take away: changes not committed (an agent's or yours, git cannot tell), the
 * branch someone switched it to, commits on no branch. Null when nothing.
 */
async function heldWork({ git, branch, known = [] }: HeldWorkArgs): Promise<string | null> {
  // All of it, where `dirty` leaves out what is never the task's: a submodule's work and Claudestrator's own folders.
  const r = await git.git('status', '--porcelain', '-z', '--ignore-submodules=none');
  if (r.code !== 0) return `git could not say what is not committed there: ${r.stderr.trim()}`;
  const files = paths(r.stdout).map((e) => e.slice(3));
  if (files.length) return `it has uncommitted changes (${files.slice(0, 5).join(', ')}${files.length > 5 ? ` and ${files.length - 5} more` : ''})`;
  const on = await git.branch();
  if (branch !== undefined && on !== 'HEAD' && on !== branch) return `it was switched to the branch ${on}`;
  return on === 'HEAD' && (await git.hasOwnCommits('HEAD', known)) ? 'it has commits that are on no branch' : null;
}

/** Removes a worktree. One without `heldWork` goes also where git asks for force: over submodules that were checked out in it. */
async function removeWorktree({ main, dir, force = false }: { main: GitRepo; dir: string; force?: boolean }): Promise<ExecResult> {
  const r = await main.git('worktree', 'remove', ...(force ? ['--force'] : []), dir);
  return r.code !== 0 && !force && /containing submodules/.test(r.stderr) ? main.git('worktree', 'remove', '--force', dir) : r;
}

interface RemoveWorktreesArgs {
  workspace: string;
  layout: StateLayout;
  state: TaskState;
  config: RepoLookup | null | undefined;
  force?: boolean | undefined;
}

/** Removes a finished task's worktrees. Keeps one that holds work (`heldWork`), and says what, unless `force`. */
async function removeWorktrees({ workspace, layout, state, config, force = false }: RemoveWorktreesArgs): Promise<{ repo: string; status: string; error?: string }[]> {
  if (state.gitMode !== 'worktree' && state.source.kind !== 'pr') return [];
  const out: { repo: string; status: string; error?: string }[] = [];
  for (const { name, checkout, dir, git } of taskRepos({ workspace, layout, state, config, names: state.repos.map((r) => r.name) })) {
    if (!(await exists(dir))) {
      out.push({ repo: name, status: 'absent' });
      continue;
    }
    const held = force ? null : await heldWork({ git, known: state.spec?.pr ? [state.spec.pr.headSha] : [] });
    if (held) {
      out.push({ repo: name, status: 'kept', error: `${dir}: ${held}` });
      continue;
    }
    const r = await removeWorktree({ main: new GitRepo(checkout), dir, force });
    out.push(r.code === 0 ? { repo: name, status: 'removed' } : { repo: name, status: 'kept', error: r.stderr.trim() });
  }
  return out;
}

export type { ExecResult, ExecOptions, TaskRepo, Prepared, PrepareErrorCode, PrepareResult, StartPoint };
export { filesOf, nonInteractiveGit, HOST_GIT, AS_TEXT, OWNER_KEY, writeStagingDirs, exec, launch, setShim, setChildEnv, getChildEnv, GitRepo, branchAt, taskRepos, pushBase, worktreeOf, sharedStart, repoCheckout, prepareRepos, taskDiff, heldWork, removeWorktree, removeWorktrees, isOwn, atStart, SLOW_GIT_MS };
