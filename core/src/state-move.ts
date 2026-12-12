// Moving a project's tasks from its workspace's `.orch` into its folder in the work directory: the config's snapshots
// and `current` first, then each task with its worktrees (git told where each went) before its folder, since a task
// left in `.orch` keeps the project there. One folder at a time, each whole or not at all, so Move run again after an
// interruption carries on where it stopped. A folder the work directory has already, and no Move copied, stays where
// it is on both sides: Move says so and leaves it to you. A task moves under its lease and lock, so no window runs or
// answers it meanwhile, and no task starts in `.orch` until Move is done.
import * as fs from 'fs';
import * as path from 'path';

import { removeIfHeld } from './file-lock';
import { exists } from './files';
import { GitRepo } from './git';
import { filterAsync } from './tool-policy';
import { startMoving, TaskService } from './store';
import { projectLayout, workspaceLayout, type StateLayout } from './state';

/** What a project's `.orch` holds that Move takes. */
interface LegacyState {
  tasks: string[];
  /** Its worktrees, `<task>/<repo>`: also those of a task deleted with uncommitted work in them. */
  worktrees: string[];
  /** The earlier versions of the project's config. */
  snapshots: string[];
}

const dirsIn = async (dir: string): Promise<string[]> =>
  (await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []))
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();

async function legacyState(workspace: string): Promise<LegacyState> {
  const old = workspaceLayout(workspace);
  const byTask = await Promise.all((await dirsIn(old.worktrees)).map(async (t) => (await dirsIn(path.join(old.worktrees, t))).map((r) => `${t}/${r}`)));
  const snapshots = (await fs.promises.readdir(old.snapshots).catch(() => [] as string[])).sort();
  return { tasks: await dirsIn(old.tasks), worktrees: byTask.flat(), snapshots };
}

/** Where the copy of a folder is put together before it is renamed in, under `root`. */
const partOf = (root: string, dst: string): string => path.join(root, '.moving', path.relative(root, dst));

/**
 * `src` to `dst` under `root`, whole: renamed on one disk; on another, copied into `root/.moving` first, then renamed
 * in and the source removed. A mark beside the copy says it is whole until the source is gone: a target with one is
 * this Move's, and only the source is left to remove. A target without one is not a copy of this source (a task of
 * the same id made in the work directory): false, and neither is touched.
 */
async function moveFolder({ src, dst, root }: { src: string; dst: string; root: string }): Promise<boolean> {
  const part = partOf(root, dst);
  const done = `${part}.done`;
  if (await exists(dst)) {
    if (!(await exists(done))) return false;
    await fs.promises.rm(src, { recursive: true, force: true });
    await fs.promises.rm(done, { force: true });
    return true;
  }
  await fs.promises.mkdir(path.dirname(dst), { recursive: true });
  try {
    await fs.promises.rename(src, dst);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
  }
  await fs.promises.rm(part, { recursive: true, force: true });
  await fs.promises.mkdir(path.dirname(part), { recursive: true });
  await fs.promises.cp(src, part, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
  await fs.promises.writeFile(done, '');
  await fs.promises.rename(part, dst);
  await fs.promises.rm(src, { recursive: true, force: true });
  await fs.promises.rm(done, { force: true });
  return true;
}

/** A file to `dst` unless one is there; the source goes either way. */
async function moveFile(src: string, dst: string): Promise<void> {
  if (!(await exists(src))) return;
  if (!(await exists(dst))) {
    await fs.promises.mkdir(path.dirname(dst), { recursive: true });
    await fs.promises.copyFile(src, dst);
  }
  await fs.promises.rm(src, { force: true });
}

/** Why a task or worktree stays in `.orch`. */
const TAKEN = ' is in the work directory already, and no Move put it there: both stay, for you to see which to keep';

/** Removes a folder only if it is empty. */
const removeIfEmpty = (dir: string): Promise<void> => fs.promises.rmdir(dir).catch(() => undefined);

interface MoveResult {
  layout: StateLayout;
  /** How many tasks and worktrees moved. */
  tasks: number;
  worktrees: number;
  /** Worktrees git could not be told of, with why: they are there, and `git worktree repair` in one fixes it. */
  unrepaired: string[];
  /** What stays in `.orch`, with why: a task that runs, or one the work directory has a task or worktree of that name of. */
  kept: string[];
}

/**
 * Moves the project's tasks, worktrees and config snapshots from `.orch` into its folder in the work directory, and
 * drops the logs of checks and services run outside a task. A task that runs, here or in another window, stays.
 */
async function moveLegacyState({ workspace, home }: { workspace: string; home: string }): Promise<MoveResult> {
  const old = workspaceLayout(workspace);
  const layout = await projectLayout({ workspace, home });
  const done = await startMoving(old.root);
  try {
    return await moveAll({ old, layout, workspace });
  } finally {
    await done();
    // What is left is .orch's own .gitignore, or something Move does not know: that stays.
    if ((await fs.promises.readdir(old.root).catch(() => [] as string[])).every((n) => n === '.gitignore')) await fs.promises.rm(old.root, { recursive: true, force: true });
  }
}

/** What the files a task holds while it runs or is written are: they stay with the folder they were taken in. */
const HELD = ['run.lease', '.lock'];

async function moveAll({ old, layout, workspace }: { old: StateLayout; layout: StateLayout; workspace: string }): Promise<MoveResult> {
  const { tasks, worktrees, snapshots } = await legacyState(workspace);
  const svc = new TaskService({ layout: old });
  await layout.ensure();
  const out: MoveResult = { layout, tasks: 0, worktrees: 0, unrepaired: [], kept: [] };
  // A folder there that no Move copied whole: another task or worktree of that name.
  const taken = async (dst: string): Promise<boolean> => (await exists(dst)) && !(await exists(`${partOf(layout.root, dst)}.done`));

  const moveWorktree = async (w: string): Promise<boolean> => {
    const [taskId, repo] = w.split('/') as [string, string];
    const dst = layout.worktree(taskId, repo);
    if (!(await moveFolder({ src: old.worktree(taskId, repo), dst, root: layout.root }))) return false;
    out.worktrees++;
    // The worktree's .git still names its repo; from inside, repair tells the repo where the worktree is now.
    const r = await new GitRepo(dst).git('worktree', 'repair');
    if (r.code !== 0) out.unrepaired.push(`${w}: ${r.stderr.trim()}`);
    return true;
  };

  for (const name of snapshots) await moveFile(path.join(old.snapshots, name), path.join(layout.snapshots, name));
  await moveFile(old.current, layout.current);
  // A task's worktrees, then its folder; one of them the work directory has already keeps the task and all of them here.
  for (const taskId of tasks) {
    const own = worktrees.filter((w) => w.startsWith(`${taskId}/`));
    const clashes = [...(await filterAsync([taskId], (t) => taken(path.join(layout.tasks, t)))), ...(await filterAsync(own, (w) => taken(path.join(layout.worktrees, w))))];
    if (clashes.length) {
      out.kept.push(...clashes.map((x) => `${x}${TAKEN}`), ...(clashes.includes(taskId) ? [] : [`${taskId}: stays with its worktree`]));
      continue;
    }
    // Its lease: no window runs it while it moves; its lock: none writes to its log meanwhile (an answer, a stop).
    const lease = await svc.takeLease(taskId);
    if (!lease.ok) {
      out.kept.push(`${taskId}: it runs (process ${lease.pid}), and moves with the next Move once it stops`);
      continue;
    }
    const src = path.join(old.tasks, taskId);
    const dst = path.join(layout.tasks, taskId);
    // What this Move's lease and lock hold: they go along with the folder and are let go there, and only they.
    let held: (string | null)[] = [];
    let moved = false;
    try {
      moved = await svc.locked(taskId, async () => {
        held = await Promise.all(HELD.map((f) => fs.promises.readFile(path.join(src, f), 'utf8').catch(() => null)));
        for (const w of own) await moveWorktree(w);
        return moveFolder({ src, dst, root: layout.root });
      });
    } finally {
      await lease.release();
      if (moved) for (const [i, f] of HELD.entries()) if (held[i] != null) await removeIfHeld(path.join(dst, f), held[i]);
    }
    // One of that id came into the work directory after the check above: it is another task, and both stay.
    if (!moved) {
      out.kept.push(`${taskId}${TAKEN}`);
      continue;
    }
    out.tasks++;
  }
  // Worktrees of a task whose folder is gone (deleted, the worktree kept for its uncommitted work).
  for (const w of worktrees.filter((x) => !tasks.includes(x.split('/')[0]!))) if (!(await moveWorktree(w))) out.kept.push(`${w}${TAKEN}`);

  // One started just before Move marked .orch, after it listed the tasks.
  for (const t of (await legacyState(workspace)).tasks.filter((x) => !tasks.includes(x))) out.kept.push(`${t}: started while the tasks moved; Move again to take it`);

  await fs.promises.rm(path.join(layout.root, '.moving'), { recursive: true, force: true });
  for (const logs of [old.gates, old.services]) await fs.promises.rm(logs, { recursive: true, force: true });
  for (const t of await dirsIn(old.worktrees)) await removeIfEmpty(path.join(old.worktrees, t));
  for (const dir of [old.worktrees, old.tasks, old.snapshots]) await removeIfEmpty(dir);
  return out;
}

export type { LegacyState, MoveResult };
export { legacyState, moveLegacyState };
