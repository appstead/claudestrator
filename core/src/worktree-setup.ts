// What a task's worktree of a repo needs that git does not hold (`repos.<name>.worktree`): files copied from your
// checkout (`copy`: a `.env.test`, a `local.properties`) and commands that make the rest (`setup`: `npm ci`). The
// worktree is new, so this runs once, before its first step; a problem is a note, and the task goes on: the checks that
// need what is missing say so. A setup that was cut short (a Stop, a crash) is run again: how far it got is written in
// the worktree's own git folder, which git shows nowhere and removes with the worktree.
import * as fs from 'fs';
import * as path from 'path';
import { getChildEnv, GitRepo } from './git';
import { EngineError } from './errors';
import { exists } from './files';
import { PLAIN_ENV, runShell, tailOf, withoutCredentials } from './gates';
import type { Launcher } from './sandbox';
import type { Config, TaskState, WorktreeSetup } from './types';

/** How long one setup command may run: an install on a cold cache takes minutes. */
const SETUP_TIMEOUT_MS = 15 * 60000;

/** The file in a worktree's git folder that says how its setup stands. */
const MARK_FILE = 'claudestrator-setup';
/** `begun`: it runs, or was cut off by a crash; `stopped`: Stop ended it, and what it had left was dropped. */
const MARKS = ['begun', 'stopped', 'done'] as const;
type Mark = (typeof MARKS)[number];

const markFile = async (dir: string): Promise<string> => path.join((await new GitRepo(dir).gitDirs())[0]!, MARK_FILE);

async function readMark(dir: string): Promise<Mark | null> {
  const text = await fs.promises.readFile(await markFile(dir), 'utf8').catch(() => '');
  return MARKS.find((m) => m === text.trim()) ?? null;
}

interface SetupDueArgs {
  dir: string;
  /** Whether the worktree was made just now. */
  made: boolean;
  /** Whether a step of the task has worked in the worktree. */
  worked(): Promise<boolean>;
}

/**
 * Whether a worktree is still to be set up: until its setup went through once. One that says nothing of it was made
 * before setups were recorded, or its task ended between making it and setting it up: a step that worked in it tells
 * the first, as a step starts only after the setup.
 */
async function setupDue({ dir, made, worked }: SetupDueArgs): Promise<boolean> {
  const mark = made ? null : await readMark(dir);
  return mark ? mark !== 'done' : made || !(await worked());
}

/** A task's worktree of a repo, for the engine to set up. */
interface TaskWorktree {
  state: TaskState;
  config: Config;
  repo: string;
  /** Whether it was made just now. */
  made: boolean;
}

interface SetUpWorktreeArgs {
  setup: WorktreeSetup;
  /** Your checkout of the repo, where `copy` is read from. */
  checkout: string;
  /** The task's worktree. */
  dir: string;
  signal?: AbortSignal | undefined;
  /** The sandbox the commands run in, as the repo's checks do; none: they run plainly. */
  launch?: Launcher | undefined;
  /** `policy.checkEnv`: credential-like variables the commands keep. */
  keepEnv?: string[] | undefined;
}

/**
 * Copies `copy` into the worktree and runs `setup` there; returns what went wrong, as notes. Only what git ignores is
 * copied: anything else would go into the task's commit and its diff. What the commands leave that git does not
 * ignore is dropped, for the same reason: the worktree is new, so nothing of the task's is in it yet. What was changed
 * there before it ran is not its own: yours is left alone, and what a crashed setup left, which may be yours as well, is
 * set aside in a git stash. A Stop fails it with `stopped`.
 */
async function setUpWorktree({ setup, checkout, dir, signal, launch, keepEnv }: SetUpWorktreeArgs): Promise<string[]> {
  const notes: string[] = [];
  const here = new GitRepo(dir);
  const mark = await markFile(dir);
  notes.push(...(await setAsideCutOff(dir)));
  await fs.promises.writeFile(mark, 'begun\n');
  const before = new Set(await here.dirty());
  const mine = new GitRepo(checkout);
  const missing: string[] = [];
  const tracked: string[] = [];
  for (const file of setup.copy ?? []) {
    const from = path.join(checkout, file);
    const to = path.join(dir, file);
    if (!(await exists(from))) missing.push(file);
    else if ((await mine.git('check-ignore', '-q', '--', file)).code !== 0) tracked.push(file);
    else if (!(await exists(to))) {
      await fs.promises.mkdir(path.dirname(to), { recursive: true });
      // A link is copied as what it leads to: a link in the worktree would let the task write into your checkout.
      await fs.promises.cp(from, to, { recursive: true, dereference: true });
    }
  }
  if (missing.length) notes.push(`worktree.copy: not in your checkout of the repo, so not copied: ${missing.map((f) => `\`${f}\``).join(', ')}; the checks that need them will fail.`);
  if (tracked.length) notes.push(`worktree.copy: not copied, as git does not ignore them and they would go into the task's commit: ${tracked.map((f) => `\`${f}\``).join(', ')}; add them to .gitignore.`);

  const env = { ...withoutCredentials(getChildEnv(), keepEnv), ...PLAIN_ENV };
  for (const cmd of setup.setup ?? []) {
    const r = await runShell(cmd, { cwd: dir, timeoutMs: SETUP_TIMEOUT_MS, env, signal, launch });
    if (r.killed === 'stopped') {
      await dropLeft(here, before);
      await fs.promises.writeFile(mark, 'stopped\n');
      throw new EngineError('stopped', `stopped while \`${cmd}\` set the worktree up; it is set up again when the task goes on`);
    }
    if (r.code !== 0) notes.push(`worktree.setup \`${cmd}\` failed (exit ${r.code}); the checks that need what it makes will fail:\n\n\`\`\`\n${tailOf(r.output)}\n\`\`\``);
  }
  const files = await dropLeft(here, before);
  if (files.length) notes.push(`worktree.setup changed what git does not ignore, which was dropped so it is not committed: ${listed(files)}.`);
  await fs.promises.writeFile(mark, 'done\n');
  return notes;
}

const listed = (files: string[]): string => `${files.slice(0, 10).map((f) => `\`${f}\``).join(', ')}${files.length > 10 ? ` and ${files.length - 10} more` : ''}`;

/** Drops what a setup changed that git does not ignore, but for what was changed `before` it; returns the files. */
async function dropLeft(here: GitRepo, before: ReadonlySet<string>): Promise<string[]> {
  const left = (await here.dirty()).filter((e) => !before.has(e));
  for (const e of left) {
    if (e.startsWith('??')) await fs.promises.rm(path.join(here.dir, e.slice(3)), { recursive: true, force: true });
    else await here.git('restore', '--staged', '--worktree', '--source=HEAD', '--', e.slice(3));
  }
  return left.map((e) => e.slice(3));
}

/** Puts what a setup cut off by a crash left in a stash, so it neither goes into the commit nor is lost; returns the note on it. */
async function setAsideCutOff(dir: string): Promise<string[]> {
  if ((await readMark(dir)) !== 'begun') return [];
  const here = new GitRepo(dir);
  const files = (await here.dirty()).map((e) => e.slice(3));
  if (!files.length) return [];
  const r = await here.git('stash', 'push', '--include-untracked', '-m', `claudestrator: left in ${dir} by a setup that was cut off`);
  if (r.code !== 0) throw new EngineError('git_failed', `what an interrupted worktree.setup left in ${dir} could not be set aside (git stash): ${r.stderr.trim()}; commit or remove it there, then retry`);
  return [`worktree.setup was cut off and runs again; what it left that git does not ignore is in a git stash (\`git stash list\`), so it is not committed: ${listed(files)}.`];
}

export type { TaskWorktree };
export { setAsideCutOff, setupDue, setUpWorktree };
