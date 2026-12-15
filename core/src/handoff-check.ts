// What stands in the way of handing a task to another machine, found before anything is sent. Here, the task and its
// repos: stopped, nothing already handed away, each repo a git repository, nothing in the work not yet saved that
// looks like a credential. There, the machine that takes it: Claude Code in place, the repos cloned with the commit
// the task's branches start from, the agents its pipeline names. Each says every problem it finds, so one try tells all.
import { GitRepo, isOwn, repoCheckout, type TaskRepo } from './git';
import { branchName } from './machine';
import { scanDiff } from './secrets';
import { exists } from './files';
import type { Config, TaskState } from './types';

/** Every reason a handoff is held up: also what a machine that answers over ssh may say, which is checked against this list. */
export const HANDOFF_BLOCK_CODES = [
  'task_done', 'not_stopped', 'handed_off', 'not_repo', 'no_base', 'secrets',
  'task_exists', 'agent_missing', 'claude_missing', 'claude_signed_out', 'base_missing',
  'bad_archive', 'branch_checked_out', 'branch_diverged', 'journal_differs', 'cancelled',
] as const;

export type HandoffBlockCode = (typeof HANDOFF_BLOCK_CODES)[number];

/** One thing that must change before the handoff goes on. */
export interface HandoffBlock {
  code: HandoffBlockCode;
  repo?: string;
  message: string;
}

/** A repo of the task that has work to take along. */
export interface RepoHandoff {
  repo: string;
  dir: string;
  branch: string;
  base: string;
  /** The commit the task's branch starts from: the machine that takes it must have it. */
  baseCommit: string;
  /** Files of the task's branch not committed yet; they go as one commit of their own. None when another branch is checked out there. */
  unsaved: string[];
  /** Ignored files and folders it holds, by name: they do not go, and what runs the task there may need them. */
  ignored: string[];
}

export interface SourceCheck {
  blocks: HandoffBlock[];
  repos: RepoHandoff[];
}

/** How many ignored names are listed per repo: a hint of what to set up, not an inventory of a `node_modules`. */
const MAX_IGNORED = 100;

async function ignoredNames(git: GitRepo): Promise<string[]> {
  const r = await git.git('ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory');
  return r.stdout
    .split('\0')
    .filter((f) => f !== '' && !isOwn(f))
    .sort()
    .slice(0, MAX_IGNORED);
}

async function checkRepo({ repo, branch, received }: { repo: TaskRepo; branch: string; received: boolean }): Promise<{ blocks: HandoffBlock[]; repo?: RepoHandoff }> {
  const { name, dir, base, git } = repo;
  if (!(await git.isRepo())) {
    // A worktree the task has not made yet holds nothing to take, nor does a checkout of a task received here that this
    // machine never had: its branch is where it came from. Your own checkout missing is something to put right.
    const notYet = (dir !== repo.checkout || received) && !(await exists(dir));
    return { blocks: notYet ? [] : [{ code: 'not_repo', repo: name, message: `${dir} is not a git repository` }] };
  }
  // The task has not started on this repo.
  if (!(await git.hasBranch(branch))) return { blocks: [] };
  const baseCommit = await git.baseRef(base, branch);
  if (baseCommit === 'HEAD') return { blocks: [{ code: 'no_base', repo: name, message: `${branch} has no common commit with ${base} in ${name}` }] };

  const blocks: HandoffBlock[] = [];
  // On another branch, what is changed in the checkout is yours, not the task's: it stays and is not looked at.
  const unsaved = (await git.branch()) === branch ? (await git.dirty()).map((entry) => entry.slice(3)) : [];
  if (unsaved.length) {
    for (const f of scanDiff(await git.unsaved()).secrets) blocks.push({ code: 'secrets', repo: name, message: `${name}: ${f.file}${f.line ? `:${f.line}` : ''} looks like ${f.what}; take it out, or commit it yourself if it is not` });
  }
  return { blocks, repo: { repo: name, dir, branch, base, baseCommit, unsaved, ignored: await ignoredNames(git) } };
}

/** The task and its repos, on the machine that hands it away. `repos` are the task's repos as `taskRepos` places them. */
export async function checkSource({ state, repos }: { state: TaskState; repos: readonly TaskRepo[] }): Promise<SourceCheck> {
  if (state.handedOff) return { blocks: [{ code: 'handed_off', message: `task ${state.taskId} was handed to ${state.handedOff.to} already` }], repos: [] };
  if (state.status === 'done') return { blocks: [{ code: 'task_done', message: `task ${state.taskId} is finished: nothing is left to hand over` }], repos: [] };
  if (state.status !== 'stopped') return { blocks: [{ code: 'not_stopped', message: `task ${state.taskId} is not stopped; stop it first` }], repos: [] };
  const branch = branchName(state);
  const blocks: HandoffBlock[] = [];
  const found: RepoHandoff[] = [];
  if (branch) {
    for (const repo of repos) {
      const one = await checkRepo({ repo, branch, received: state.cameFrom !== undefined });
      blocks.push(...one.blocks);
      if (one.repo) found.push(one.repo);
    }
  }
  return { blocks, repos: found };
}

/** What the machine that takes the task is asked: what it needs of the task before it can run it. */
export interface DestinationRequest {
  taskId: string;
  /** The agents the task's pipeline runs. */
  agents: string[];
  repos: { name: string; baseCommit: string }[];
}

export function destinationRequest({ state, source }: { state: TaskState; source: SourceCheck }): DestinationRequest {
  return {
    taskId: state.taskId,
    agents: [...new Set(state.pipeline.stages.map((s) => s.agent))],
    repos: source.repos.map((r) => ({ name: r.repo, baseCommit: r.baseCommit })),
  };
}

/** What the machine that takes the task knows of itself. */
export interface DestinationHere {
  workspace: string;
  config: Pick<Config, 'agents' | 'repos' | 'baseBranch'>;
  /** The task with this id as this machine has it, or null; a task it handed away may come back. */
  existing: TaskState | null;
  /** Whether Claude Code is installed and found. */
  claude: boolean;
  /** Whether it is signed in there; left out when that was not looked at. */
  signedIn?: boolean;
}

export async function checkDestination({ request, here }: { request: DestinationRequest; here: DestinationHere }): Promise<HandoffBlock[]> {
  const blocks: HandoffBlock[] = [];
  if (!here.claude) blocks.push({ code: 'claude_missing', message: 'Claude Code is not installed on this machine, or not found' });
  else if (here.signedIn === false) blocks.push({ code: 'claude_signed_out', message: 'Claude Code is not signed in on this machine: run `claude auth login` there (or set an API key for it), and hand the task over again' });
  if (here.existing && !here.existing.handedOff) blocks.push({ code: 'task_exists', message: `this machine has a task ${request.taskId} already` });
  for (const agent of request.agents) {
    if (!here.config.agents[agent]) blocks.push({ code: 'agent_missing', message: `this machine's config has no agent ${agent}, which the task's pipeline runs` });
  }
  for (const { name, baseCommit } of request.repos) {
    const dir = repoCheckout({ workspace: here.workspace, config: here.config, name });
    const git = new GitRepo(dir);
    if (!(await git.isRepo())) {
      blocks.push({ code: 'not_repo', repo: name, message: `${dir} is not a git repository: clone ${name} there` });
    } else if ((await git.git('cat-file', '-e', `${baseCommit}^{commit}`)).code !== 0) {
      blocks.push({ code: 'base_missing', repo: name, message: `${name} in ${dir} does not have commit ${baseCommit.slice(0, 10)}, which the task's branch starts from: fetch it there` });
    }
  }
  return blocks;
}
