// Before a task is handed to another machine: what the sending side and the receiving side each check, on real repos.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';

import { checkDestination, checkSource, destinationRequest, type DestinationHere } from '../src/handoff-check';
import { taskRepos } from '../src/git';
import { workspaceLayout } from '../src/state';
import { git, workspace } from './helpers/e2e';
import type { Config, TaskState } from '../src/types';

const lookup = { repos: {}, baseBranch: 'main' } as unknown as Pick<Config, 'repos' | 'baseBranch'>;
const BRANCH = 'feat/cap-bets';
const AWS_KEY = 'AKIAABCDEFGHIJKLMNOP';

/** A task of these repos on `feat/cap-bets`, in this state. */
const task = (patch: Partial<TaskState> = {}): TaskState =>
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

const reposOf = (ws: string, state: TaskState) => taskRepos({ workspace: ws, layout: workspaceLayout(ws), state, config: lookup, names: state.repos.map((r) => r.name) });
const commit = (dir: string, message: string): void => void git(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-am', message);

/** A workspace with `api` on the task's branch, a commit ahead of main, and a clean tree. */
function onBranch(): { ws: string; dir: string } {
  const ws = workspace(['api'], '');
  const dir = path.join(ws, 'api');
  git(dir, 'checkout', '-q', '-b', BRANCH);
  fs.writeFileSync(path.join(dir, 'bets.txt'), 'cap\n');
  git(dir, 'add', '.');
  commit(dir, 'cap bets');
  return { ws, dir };
}

test('handoff check: a stopped task with its work committed has nothing in the way, and says what it holds back', async () => {
  const { ws, dir } = onBranch();
  fs.writeFileSync(path.join(dir, '.gitignore'), '.env\nnode_modules/\n');
  git(dir, 'add', '.');
  commit(dir, 'ignore');
  fs.writeFileSync(path.join(dir, '.env'), 'TOKEN=1\n');
  fs.mkdirSync(path.join(dir, 'node_modules'));
  fs.writeFileSync(path.join(dir, 'node_modules', 'x.js'), '1');

  const state = task();
  const r = await checkSource({ state, repos: reposOf(ws, state) });
  assert.deepEqual(r.blocks, []);
  assert.deepEqual(r.repos, [{ repo: 'api', dir, branch: BRANCH, base: 'main', baseCommit: git(dir, 'rev-parse', 'main'), unsaved: [], ignored: ['.env', 'node_modules/'] }]);
});

test('handoff check: a task that runs, is finished or was handed away is not handed, and the repos are not looked at', async () => {
  const { ws } = onBranch();
  for (const [patch, code] of [
    [{ status: 'active' }, 'not_stopped'],
    [{ status: 'waiting' }, 'not_stopped'],
    [{ status: 'done' }, 'task_done'],
    [{ handedOff: { handoffId: 'h', to: 'droplet' } }, 'handed_off'],
  ] as [Partial<TaskState>, string][]) {
    const state = task(patch);
    const r = await checkSource({ state, repos: reposOf(ws, state) });
    assert.deepEqual([r.blocks.map((b) => b.code), r.repos], [[code], []], code);
  }
});

test('handoff check: work not committed yet is listed, to go as a commit of its own', async () => {
  const { ws, dir } = onBranch();
  fs.appendFileSync(path.join(dir, 'bets.txt'), 'more\n');
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'wip\n');
  const state = task();
  const r = await checkSource({ state, repos: reposOf(ws, state) });
  assert.deepEqual(r.blocks, []);
  assert.deepEqual(r.repos[0]!.unsaved, ['bets.txt', 'notes.txt']);
});

test('handoff check: a credential in the work not committed stops it, said by file and kind and never by value', async () => {
  const { ws, dir } = onBranch();
  fs.writeFileSync(path.join(dir, 'deploy.sh'), `export AWS_ACCESS_KEY_ID=${AWS_KEY}\n`);
  fs.writeFileSync(path.join(dir, '.env'), 'A=1\n');
  const state = task();
  const r = await checkSource({ state, repos: reposOf(ws, state) });
  assert.deepEqual(r.blocks.map((b) => [b.code, b.repo]), [['secrets', 'api'], ['secrets', 'api']]);
  const said = r.blocks.map((b) => b.message).join('\n');
  assert.match(said, /deploy\.sh:1 looks like an AWS access key/);
  assert.match(said, /\.env looks like a file that holds credentials by its name/);
  assert.equal(said.includes(AWS_KEY), false, 'the credential is not repeated');
});

test("handoff check: with another branch checked out the changes there are yours, and are neither listed nor read", async () => {
  const { ws, dir } = onBranch();
  git(dir, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(dir, 'README.md'), `mine ${AWS_KEY}\n`);
  const state = task();
  const r = await checkSource({ state, repos: reposOf(ws, state) });
  assert.deepEqual(r.blocks, []);
  assert.deepEqual([r.repos[0]!.branch, r.repos[0]!.unsaved], [BRANCH, []], 'the branch still goes, as it was committed');
});

test('handoff check: a repo the task has not started on has nothing to take; a checkout that is no repository is said', async () => {
  const ws = workspace(['api'], '');
  const state = task();
  assert.deepEqual(await checkSource({ state, repos: reposOf(ws, state) }), { blocks: [], repos: [] }, 'no branch yet');

  const bare = path.join(ws, 'docs');
  fs.mkdirSync(bare);
  const docs = task({ repos: [{ name: 'docs', mode: 'full' }] as TaskState['repos'] });
  const r = await checkSource({ state: docs, repos: reposOf(ws, docs) });
  assert.deepEqual(r.blocks, [{ code: 'not_repo', repo: 'docs', message: `${bare} is not a git repository` }]);

  const worktrees = task({ gitMode: 'worktree' });
  assert.deepEqual(await checkSource({ state: worktrees, repos: reposOf(ws, worktrees) }), { blocks: [], repos: [] }, 'a worktree not made yet holds nothing');
});

test('handoff check: what the receiving machine is asked is the agents of the pipeline once each and where each branch starts', async () => {
  const { ws } = onBranch();
  const state = task();
  const source = await checkSource({ state, repos: reposOf(ws, state) });
  assert.deepEqual(destinationRequest({ state, source }), { taskId: 'T-1', agents: ['planner', 'developer'], repos: [{ name: 'api', baseCommit: source.repos[0]!.baseCommit }] });
});

/** A receiving machine with `api` cloned, the agents `planner` and `developer`, Claude Code found. */
function here(patch: Partial<DestinationHere> = {}): DestinationHere {
  const ws = workspace(['api'], '');
  return { workspace: ws, config: { agents: { planner: {}, developer: {} }, repos: {}, baseBranch: 'main' } as unknown as DestinationHere['config'], existing: null, claude: true, ...patch };
}

test('handoff check: a machine with Claude Code, the repo and the commit the branch starts from takes the task', async () => {
  const h = here();
  const baseCommit = git(path.join(h.workspace, 'api'), 'rev-parse', 'main');
  assert.deepEqual(await checkDestination({ request: { taskId: 'T-1', agents: ['planner', 'developer'], repos: [{ name: 'api', baseCommit }] }, here: h }), []);
  const back = here({ existing: { taskId: 'T-1', handedOff: { handoffId: 'h', to: 'laptop' } } as unknown as TaskState });
  assert.deepEqual(await checkDestination({ request: { taskId: 'T-1', agents: [], repos: [] }, here: back }), [], 'a task it handed away comes back');
});

test('handoff check: a machine that lacks what the task needs says each thing', async () => {
  const h = here({ claude: false, existing: { taskId: 'T-1' } as unknown as TaskState });
  const request = { taskId: 'T-1', agents: ['planner', 'auditor'], repos: [{ name: 'api', baseCommit: '1'.repeat(40) }, { name: 'web', baseCommit: '2'.repeat(40) }] };
  const blocks = await checkDestination({ request, here: h });
  assert.deepEqual(blocks.map((b) => [b.code, b.repo ?? null]), [['claude_missing', null], ['task_exists', null], ['agent_missing', null], ['base_missing', 'api'], ['not_repo', 'web']]);
  assert.match(blocks.find((b) => b.code === 'agent_missing')!.message, /no agent auditor/);
  assert.match(blocks.find((b) => b.code === 'base_missing')!.message, /does not have commit 1111111111/);
  assert.match(blocks.find((b) => b.code === 'not_repo')!.message, /clone web there/);
});
