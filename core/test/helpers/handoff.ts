// What the tests of a task's handoff share: real repos in a temp workspace, and a task on a branch in them.
import * as fs from 'fs';
import * as path from 'path';

import { taskRepos } from '../../src/git';
import { workspaceLayout } from '../../src/state';
import { git, workspace } from './e2e';
import type { Config, TaskState } from '../../src/types';

const lookup = { repos: {}, baseBranch: 'main' } as unknown as Pick<Config, 'repos' | 'baseBranch'>;
export const BRANCH = 'feat/cap-bets';
export const AWS_KEY = 'AKIAABCDEFGHIJKLMNOP';

/** A task of these repos on `feat/cap-bets`, in this state. */
export const task = (patch: Partial<TaskState> = {}): TaskState =>
  ({
    taskId: 'T-1',
    source: { kind: 'text', text: 'x' },
    gitMode: 'branch',
    status: 'stopped',
    plan: { type: 'feat', slug: 'cap-bets', title: 'Cap bets', repos: [] },
    repos: [{ name: 'api', mode: 'full' }],
    pipeline: { stages: [{ agent: 'planner' }, { agent: 'developer' }, { agent: 'developer' }] },
    ...patch,
  }) as unknown as TaskState;

export const reposOf = (ws: string, state: TaskState) => taskRepos({ workspace: ws, layout: workspaceLayout(ws), state, config: lookup, names: state.repos.map((r) => r.name) });
export const commit = (dir: string, message: string): void => void git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-am', message);

/** A workspace with `api` on the task's branch, a commit ahead of main, and a clean tree. */
export function onBranch(): { ws: string; dir: string } {
  const ws = workspace(['api'], '');
  const dir = path.join(ws, 'api');
  git(dir, 'checkout', '-q', '-b', BRANCH);
  fs.writeFileSync(path.join(dir, 'bets.txt'), 'cap\n');
  git(dir, 'add', '.');
  commit(dir, 'cap bets');
  return { ws, dir };
}
