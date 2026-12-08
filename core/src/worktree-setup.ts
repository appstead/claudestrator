// What a task's worktree of a repo needs that git does not hold (`repos.<name>.worktree`): files copied from your
// checkout (`copy`: a `.env.test`, a `local.properties`) and commands that make the rest (`setup`: `npm ci`). The
// worktree is new, so this runs once, before its first step; a problem is a note, and the task goes on: the checks that
// need what is missing say so.
import * as fs from 'fs';
import * as path from 'path';
import { getChildEnv, GitRepo } from './git';
import { exists } from './files';
import { PLAIN_ENV, runShell, tailOf, withoutCredentials } from './gates';
import type { Launcher } from './sandbox';
import type { WorktreeSetup } from './types';

/** How long one setup command may run: an install on a cold cache takes minutes. */
const SETUP_TIMEOUT_MS = 15 * 60000;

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
 * ignore is dropped, for the same reason: the worktree is new, so nothing of the task's is in it yet.
 */
async function setUpWorktree({ setup, checkout, dir, signal, launch, keepEnv }: SetUpWorktreeArgs): Promise<string[]> {
  const notes: string[] = [];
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
    if (r.killed === 'stopped') return notes;
    if (r.code !== 0) notes.push(`worktree.setup \`${cmd}\` failed (exit ${r.code}); the checks that need what it makes will fail:\n\n\`\`\`\n${tailOf(r.output)}\n\`\`\``);
  }
  const here = new GitRepo(dir);
  const left = await here.dirty();
  if (left.length) {
    const files = left.map((e) => e.slice(3));
    for (const e of left) {
      if (e.startsWith('??')) await fs.promises.rm(path.join(dir, e.slice(3)), { recursive: true, force: true });
      else await here.git('restore', '--staged', '--worktree', '--source=HEAD', '--', e.slice(3));
    }
    notes.push(`worktree.setup changed what git does not ignore, which was dropped so it is not committed: ${files.slice(0, 10).map((f) => `\`${f}\``).join(', ')}${files.length > 10 ? ` and ${files.length - 10} more` : ''}.`);
  }
  return notes;
}

export { setUpWorktree };
