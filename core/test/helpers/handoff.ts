// What the tests of a task's handoff share: real repos in a temp workspace, and a task on a branch in them.
import * as fs from 'fs';
import * as path from 'path';

import type { TaskFolder } from '../../src/handoff-export';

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

const PIPELINE = { mode: 'full', stages: [{ agent: 'planner', output: 'plan', scope: 'task', approval: true }, { agent: 'developer', output: 'code', scope: 'repo', approval: false }], reviewLoop: null };

/** The log of a task that was created and stopped: one that replays. */
export const journal = (): string =>
  [
    { seq: 1, type: 'task_created', taskId: 'T-1', input: 'x', source: { kind: 'text', text: 'x' }, auto: false, pipeline: PIPELINE, limits: { reviewRounds: 2, gateAttempts: 3 }, knownRepos: ['api'], at: '2026-12-07T09:00:00.000Z' },
    { seq: 2, type: 'stopped', at: '2026-12-07T09:30:00.000Z' },
  ]
    .map((e) => `${JSON.stringify(e)}\n`)
    .join('');

/** The same task with the plan its branch is named from: a log that replays to a state with a branch, as one made by a planner does. */
export const plannedJournal = (): string => {
  const lines = journal().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { seq: number });
  const plan = { seq: 2, type: 'intake_completed', plan: { type: 'feat', slug: 'cap-bets', title: 'Cap bets', repos: [{ name: 'api', mode: 'full' }], openQuestions: [] }, at: '2026-12-07T09:10:00.000Z' };
  return [lines[0], plan, { ...lines[1], seq: 3 }].map((e) => `${JSON.stringify(e)}\n`).join('');
};

/** The task's folder in the workspace, with what a stopped task leaves in it (and a lock, a lease and a link that must stay), and a store over it. Made again as it was when called again. */
export function taskFolder(ws: string): { dir: string; tasks: TaskFolder } {
  const dir = path.join(workspaceLayout(ws).tasks, 'T-1');
  fs.mkdirSync(path.join(dir, 'plan'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'transcripts'), { recursive: true });
  if (!fs.existsSync(path.join(dir, 'events.ndjson'))) fs.writeFileSync(path.join(dir, 'events.ndjson'), journal());
  fs.writeFileSync(path.join(dir, 'ticket.md'), '# ticket\n');
  fs.writeFileSync(path.join(dir, 'plan', 'planner.md'), 'the plan\n');
  fs.writeFileSync(path.join(dir, 'transcripts', 'developer.ndjson'), '{"line":1}\n');
  fs.writeFileSync(path.join(dir, '.lock'), '1 x\n');
  fs.writeFileSync(path.join(dir, 'run.lease'), '1 y\n');
  if (!fs.readdirSync(dir).includes('hosts-link')) fs.symlinkSync('/etc/hosts', path.join(dir, 'hosts-link'));
  return { dir, tasks: { dir: () => dir, locked: (_id, fn) => fn() } };
}
