// Moving a project's tasks from its workspace's `.orch` into its folder in the work directory: worktrees first (git
// told where each went), then the config's snapshots and `current`, the tasks last, since a task left in `.orch` keeps
// the project there. One folder at a time, each whole or not at all, so Move run again after an interruption carries
// on where it stopped.
import * as fs from 'fs';
import * as path from 'path';

import { exists } from './files';
import { GitRepo } from './git';
import { projectLayout, workspaceLayout, type StateLayout } from './state';

/** What a project's `.orch` holds that Move takes. */
interface LegacyState {
  tasks: string[];
  /** Its worktrees, `<task>/<repo>`. */
  worktrees: string[];
}

const dirsIn = async (dir: string): Promise<string[]> =>
  (await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []))
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();

async function legacyState(workspace: string): Promise<LegacyState> {
  const old = workspaceLayout(workspace);
  const byTask = await Promise.all((await dirsIn(old.worktrees)).map(async (t) => (await dirsIn(path.join(old.worktrees, t))).map((r) => `${t}/${r}`)));
  return { tasks: await dirsIn(old.tasks), worktrees: byTask.flat() };
}

/**
 * `src` to `dst` under `root`, whole: renamed on one disk; on another, copied into `root/.moving` first, then renamed
 * in and the source removed. A target already there is one an earlier Move copied whole: only the source is left.
 */
async function moveFolder({ src, dst, root }: { src: string; dst: string; root: string }): Promise<void> {
  if (await exists(dst)) return void (await fs.promises.rm(src, { recursive: true, force: true }));
  await fs.promises.mkdir(path.dirname(dst), { recursive: true });
  try {
    return await fs.promises.rename(src, dst);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EXDEV') throw e;
  }
  const part = path.join(root, '.moving', path.relative(root, dst));
  await fs.promises.rm(part, { recursive: true, force: true });
  await fs.promises.mkdir(path.dirname(part), { recursive: true });
  await fs.promises.cp(src, part, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
  await fs.promises.rename(part, dst);
  await fs.promises.rm(src, { recursive: true, force: true });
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

/** Removes a folder only if it is empty. */
const removeIfEmpty = (dir: string): Promise<void> => fs.promises.rmdir(dir).catch(() => undefined);

interface MoveResult {
  layout: StateLayout;
  tasks: number;
  worktrees: number;
  /** Worktrees git could not be told of, with why: they are there, and `git worktree repair` in one fixes it. */
  unrepaired: string[];
}

/**
 * Moves the project's tasks, worktrees and config snapshots from `.orch` into its folder in the work directory, and
 * drops the logs of checks and services run outside a task. The caller makes sure no task runs.
 */
async function moveLegacyState({ workspace, home }: { workspace: string; home: string }): Promise<MoveResult> {
  const old = workspaceLayout(workspace);
  const layout = await projectLayout({ workspace, home });
  const { tasks, worktrees } = await legacyState(workspace);
  await layout.ensure();

  const unrepaired: string[] = [];
  for (const w of worktrees) {
    const [taskId, repo] = w.split('/') as [string, string];
    const dst = layout.worktree(taskId, repo);
    await moveFolder({ src: old.worktree(taskId, repo), dst, root: layout.root });
    // The worktree's .git still names its repo; from inside, repair tells the repo where the worktree is now.
    const r = await new GitRepo(dst).git('worktree', 'repair');
    if (r.code !== 0) unrepaired.push(`${w}: ${r.stderr.trim()}`);
  }
  for (const name of await fs.promises.readdir(old.snapshots).catch(() => [] as string[])) await moveFile(path.join(old.snapshots, name), path.join(layout.snapshots, name));
  await moveFile(old.current, layout.current);
  for (const taskId of tasks) await moveFolder({ src: path.join(old.tasks, taskId), dst: path.join(layout.tasks, taskId), root: layout.root });

  await fs.promises.rm(path.join(layout.root, '.moving'), { recursive: true, force: true });
  for (const logs of [old.gates, old.services]) await fs.promises.rm(logs, { recursive: true, force: true });
  for (const t of await dirsIn(old.worktrees)) await removeIfEmpty(path.join(old.worktrees, t));
  for (const dir of [old.worktrees, old.tasks, old.snapshots]) await removeIfEmpty(dir);
  // What is left is .orch's own .gitignore, or something Move does not know: that stays.
  if ((await fs.promises.readdir(old.root).catch(() => [] as string[])).every((n) => n === '.gitignore')) await fs.promises.rm(old.root, { recursive: true, force: true });
  return { layout, tasks: tasks.length, worktrees: worktrees.length, unrepaired };
}

export type { LegacyState, MoveResult };
export { legacyState, moveLegacyState };
