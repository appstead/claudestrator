// Where Claudestrator keeps what it writes for a project: its tasks (event logs, plans, reports, transcripts), the
// task last started, the tasks' worktrees, the logs of checks and services run outside a task, and the earlier
// versions of the project's config. Only this file says where; everything else asks a StateLayout.
import * as path from 'path';

/** The state folder inside a workspace: `<workspace>/.orch`. */
const ORCH_DIR = '.orch';

interface StateLayout {
  /** The folder all of it is in. */
  readonly root: string;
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
  /** Where a task works on a repo in a worktree of its own. */
  worktree(taskId: string, repo: string): string;
}

function stateLayout(root: string): StateLayout {
  return {
    root,
    tasks: path.join(root, 'tasks'),
    current: path.join(root, 'current'),
    gates: path.join(root, 'gates'),
    services: path.join(root, 'services'),
    snapshots: path.join(root, 'config-snapshots'),
    worktree: (taskId, repo) => path.join(root, 'worktrees', taskId, repo),
  };
}

/** A workspace's state in its own `.orch` folder. */
const workspaceLayout = (workspace: string): StateLayout => stateLayout(path.join(workspace, ORCH_DIR));

export type { StateLayout };
export { ORCH_DIR, stateLayout, workspaceLayout };
