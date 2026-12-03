// Where Claudestrator keeps what it writes for a project: its tasks (event logs, plans, reports, transcripts), the
// task last started, the tasks' worktrees, the logs of checks and services run outside a task, and the earlier
// versions of the project's config. Only this file says where; everything else asks a StateLayout.
//
// A project keeps them in a folder of its own in the work directory (~/.claudestrator/projects/<name>-<key>), out of
// its repos: no copy of the code in the workspace for tests, linters and the editor to find, and no task history for
// `git clean` to take. A project that already has tasks in its workspace's `.orch` keeps them there until they move.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as YAML from 'yaml';

import { workspaceKey } from './daemon/discovery';
import { userConfigFile, within } from './config-util';

/** The state folder inside a workspace, as it was: `<workspace>/.orch`. */
const ORCH_DIR = '.orch';
/** The work directory's folder of projects. */
const PROJECTS_DIR = 'projects';
/** In a project's folder: which workspace it is (`{ "path": <its real path> }`). */
const PROJECT_FILE = 'project.json';

interface StateLayout {
  /** The folder all of it is in. */
  readonly root: string;
  /** In the workspace's `.orch`: it keeps a .gitignore there, and moves to the work directory once asked. */
  readonly legacy: boolean;
  /** One folder per task: `tasks/<id>`. */
  readonly tasks: string;
  /** The id of the task last started here. */
  readonly current: string;
  /** The logs of checks run from Repos & checks, outside a task. */
  readonly gates: string;
  /** The logs of the repos' services. */
  readonly services: string;
  /** Earlier versions of the project's config.yaml (snapshots.ts). */
  readonly snapshots: string;
  /** What only Claudestrator writes in `root` itself: the .gitignore of `.orch`, or the project's `project.json`. */
  readonly own: string;
  /** The tasks' worktrees, `<task>/<repo>`. */
  readonly worktrees: string;
  /** Where a task works on a repo in a worktree of its own. */
  worktree(taskId: string, repo: string): string;
  /** Makes the folder, with its .gitignore or project.json, before the first write in it. */
  ensure(): Promise<void>;
}

interface LayoutArgs {
  root: string;
  legacy: boolean;
  /** The workspace's real path, which a project's folder records. */
  workspace: string;
}

function stateLayout({ root, legacy, workspace }: LayoutArgs): StateLayout {
  const own = path.join(root, legacy ? '.gitignore' : PROJECT_FILE);
  const worktrees = path.join(root, 'worktrees');
  return {
    root,
    legacy,
    tasks: path.join(root, 'tasks'),
    current: path.join(root, 'current'),
    gates: path.join(root, 'gates'),
    services: path.join(root, 'services'),
    snapshots: path.join(root, 'config-snapshots'),
    own,
    worktrees,
    worktree: (taskId, repo) => path.join(worktrees, taskId, repo),
    ensure: async () => {
      await fs.promises.mkdir(root, { recursive: true });
      // Written once: a .gitignore keeps `.orch` out of commits; project.json says whose folder this is.
      const text = legacy ? '*\n' : `${JSON.stringify({ path: workspace }, null, 2)}\n`;
      await fs.promises.writeFile(own, text, { flag: 'wx' }).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'EEXIST') throw e;
      });
    },
  };
}

/** A workspace's state in its own `.orch` folder. */
const workspaceLayout = (workspace: string): StateLayout => stateLayout({ root: path.join(workspace, ORCH_DIR), legacy: true, workspace });

/** `~` and `~/…` from the home folder. */
const expandHome = (p: string, home: string): string => (p === '~' ? home : p.startsWith('~/') || p.startsWith('~\\') ? path.join(home, p.slice(2)) : p);

/**
 * `workDir` as the folder it names, or null when it names none of its own: a relative path (each process would take
 * it from its own working folder: the window, the background engine and the desktop app each somewhere else), your
 * home folder, one above it, or the whole disk.
 */
function workDirFolder(value: string, home: string): string | null {
  const expanded = expandHome(value.trim(), home);
  if (!path.isAbsolute(expanded)) return null;
  const abs = path.resolve(expanded);
  return abs === path.parse(abs).root || within(path.resolve(home), abs) ? null : abs;
}

/**
 * The work directory: `workDir` of your own config.yaml, else `~/.claudestrator`. Read from that file alone, so a
 * config with an error elsewhere still finds the tasks; a value the config's own check refuses is not used either
 * (that check says what is wrong with it), so no host puts the tasks where another would not look.
 */
async function workDirOf(home: string): Promise<string> {
  const fallback = path.join(home, '.claudestrator');
  const text = await fs.promises.readFile(userConfigFile(home), 'utf8').catch(() => null);
  if (text === null) return fallback;
  let doc: unknown;
  try {
    doc = YAML.parse(text);
  } catch {
    return fallback;
  }
  const value = doc && typeof doc === 'object' ? (doc as { workDir?: unknown }).workDir : undefined;
  return (typeof value === 'string' && workDirFolder(value, home)) || fallback;
}

/** A project's folder in the work directory: its folder's name, for people, and its key, for a folder of one. */
function projectFolder({ workDir, realWorkspace }: { workDir: string; realWorkspace: string }): string {
  const name = path.basename(realWorkspace).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '').slice(0, 24) || 'workspace';
  return path.join(workDir, PROJECTS_DIR, `${name}-${workspaceKey(realWorkspace)}`);
}

/** Whether a state folder holds a task. */
async function hasTasks(root: string): Promise<boolean> {
  const entries = await fs.promises.readdir(path.join(root, 'tasks'), { withFileTypes: true }).catch(() => []);
  return entries.some((e) => e.isDirectory());
}

interface Where {
  workspace: string;
  home?: string | undefined;
}

/** The workspace's folder in the work directory, wherever its tasks are now. */
async function projectLayout({ workspace, home = os.homedir() }: Where): Promise<StateLayout> {
  const realWorkspace = await fs.promises.realpath(workspace).catch(() => path.resolve(workspace));
  return stateLayout({ root: projectFolder({ workDir: await workDirOf(home), realWorkspace }), legacy: false, workspace: realWorkspace });
}

/**
 * Where a workspace's state is: its `.orch` while that has tasks and its folder in the work directory has none, else
 * that folder. Once the tasks are there, one that turns up in `.orch` (from a host that keeps to it) does not hide
 * them: it waits there for Move, which Settings offer.
 */
async function resolveLayout({ workspace, home }: Where): Promise<StateLayout> {
  const project = await projectLayout({ workspace, home });
  if (!(await hasTasks(path.join(workspace, ORCH_DIR))) || (await hasTasks(project.root))) return project;
  return workspaceLayout(workspace);
}

/**
 * The folders of the work directory's other projects: their tickets, plans and transcripts are no business of an
 * agent of this one. Read when asked: a project made since is among them. Those beside this project's own folder
 * too, when `workDir` changed since its engine was made: the engine still works there until the window reloads.
 */
async function otherProjects({ home, layout }: { home: string; layout: StateLayout }): Promise<string[]> {
  const dirs = new Set([path.join(await workDirOf(home), PROJECTS_DIR), ...(layout.legacy ? [] : [path.dirname(layout.root)])]);
  const found = await Promise.all(
    [...dirs].map(async (dir) => (await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name)))
  );
  return found.flat().filter((p) => p !== layout.root);
}

interface WorkDirProblemArgs {
  workDir: string;
  home: string;
  /** The workspace and every configured repo: the folders agents write in. */
  dirs: string[];
}

/**
 * Why `workDir` may not hold the tasks, or null: the whole home folder or disk, where an agent's own folders would
 * sit inside it, or a folder agents write in (a workspace or repo), or one holding such a folder, which the work
 * directory's read rules would then hide from the agents.
 */
function workDirProblem({ workDir, home, dirs }: WorkDirProblemArgs): string | null {
  const abs = workDirFolder(workDir, home);
  if (abs === null) return `workDir ${workDir} is your home folder, one above it, the whole disk or no full path: name a folder of its own, e.g. ~/.claudestrator`;
  const resolved = dirs.map((d) => path.resolve(d));
  const holder = resolved.find((d) => within(abs, d));
  if (holder) return `workDir ${workDir} is inside ${holder}, where agents write: name a folder outside the workspace and its repos`;
  const held = resolved.find((d) => within(d, abs));
  if (held) return `workDir ${workDir} holds ${held}: name a folder outside the workspace and its repos`;
  return null;
}

export type { StateLayout };
export { ORCH_DIR, PROJECTS_DIR, stateLayout, workspaceLayout, workDirOf, projectFolder, projectLayout, resolveLayout, otherProjects, workDirProblem };
