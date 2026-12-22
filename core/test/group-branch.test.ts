// A group with one branch (`oneBranch`): its tasks go one after another on it, each with its own commit and its own
// diff, and one PR per repo is for them all.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import * as config from '../src/config';
import { getChildEnv, GitRepo, prepareRepos, setChildEnv, taskDiff, taskRepos } from '../src/git';
import { branchName } from '../src/machine';
import { openingTitle, withTaskSection } from '../src/pr';
import { validateConfigLayer } from '../src/protocol';
import { workspaceLayout } from '../src/state';
import { git, harness, only, runTask, text, waitFor, workspace } from './helpers/e2e';
import type { Config, TaskState } from '../src/types';

const BRANCH = 'feat/PROJ-59-billing';
const CONFIG = { repos: {}, baseBranch: 'main' } as unknown as Pick<Config, 'repos' | 'baseBranch'>;

/** A task of the group Billing, planned for `api`. */
const task = (taskId: string, gitMode: 'branch' | 'worktree' = 'branch', more: Partial<TaskState> = {}): TaskState =>
  ({ taskId, source: { kind: 'jira', key: taskId }, gitMode, group: { id: 'billing', type: 'story', label: 'Billing', jira: 'PROJ-59', oneBranch: true }, plan: { type: 'fix', slug: taskId.toLowerCase(), title: 'x', repos: [] }, repos: [{ name: 'api', mode: 'full' }], ...more }) as unknown as TaskState;

/** `api` with a bare origin that has main. */
function withOrigin(): { ws: string; api: string; origin: string } {
  const ws = workspace(['api'], '');
  const api = path.join(ws, 'api');
  const origin = path.join(ws, 'api-origin.git');
  git(ws, 'init', '-q', '--bare', origin);
  git(api, 'remote', 'add', 'origin', origin);
  git(api, 'push', '-q', 'origin', 'main');
  return { ws, api, origin };
}

const commit = (dir: string, file: string, message = file): string => {
  fs.writeFileSync(path.join(dir, file), `${file}\n`);
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
};

const prepare = (ws: string, state: TaskState, unfinished: string[] = []) => prepareRepos({ workspace: ws, layout: workspaceLayout(ws), state, config: CONFIG, taskUnfinished: async (id) => unfinished.includes(id) });

test('group branch: off unless the group says so, saved with it, and the name is the same for each of its tasks', async () => {
  const ws = workspace([], '');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-gb-h-'));
  const id = await config.saveGroup({ workspace: ws, home, type: 'story', label: 'Billing', jira: 'PROJ-59' });
  const groupOf = async () => {
    const r = await config.loadConfig({ workspace: ws, home });
    assert.ok(r.ok);
    return r.config.groups[id]!;
  };
  assert.equal((await groupOf()).oneBranch, undefined, 'off by default');
  await config.saveGroup({ workspace: ws, home, id, type: 'story', label: 'Billing', jira: 'PROJ-59', oneBranch: true });
  assert.equal((await groupOf()).oneBranch, true);
  await config.saveGroup({ workspace: ws, home, id, type: 'story', label: 'Billing', jira: 'PROJ-59', oneBranch: false });
  assert.equal((await groupOf()).oneBranch, undefined);
  assert.match(validateConfigLayer({ groups: { x: { type: 'epic', label: 'X', oneBranch: 'yes' } } }).join('\n'), /oneBranch: expected true or false/);

  assert.equal(branchName(task('PROJ-60')), BRANCH);
  assert.equal(branchName(task('PROJ-61')), BRANCH);
  const { group, ...alone } = task('PROJ-60');
  assert.equal(branchName({ ...alone, group: { ...group!, oneBranch: false } } as TaskState), 'fix/PROJ-60-proj-60');
  assert.equal(branchName({ ...task('PROJ-60'), group: { id: 'proj-59', type: 'story', label: 'Billing', jira: 'PROJ-59', oneBranch: true } } as TaskState), 'feat/PROJ-59', "a ticket's own group says its key once");
  assert.equal(branchName({ ...task('PROJ-60'), plan: undefined } as unknown as TaskState), null, 'none before the plan');
  assert.equal(openingTitle(task('PROJ-60')), 'feat: Billing (PROJ-59)', 'the PR is named after the group');
});

for (const mode of ['branch', 'worktree'] as const) {
  test(`group branch: the next task goes on where the last left it, with a diff of its own (${mode} mode)`, async () => {
    const { ws, api, origin } = withOrigin();
    const layout = workspaceLayout(ws);
    const a = task('PROJ-60', mode);
    const first = await prepare(ws, a);
    assert.ok(first.ok, JSON.stringify(first));
    assert.deepEqual(first.starts, { api: git(api, 'rev-parse', 'main') });
    const dirOf = (s: TaskState): string => taskRepos({ workspace: ws, layout, state: s, config: CONFIG, names: ['api'] })[0]!.dir;
    commit(dirOf(a), 'a.txt');
    git(dirOf(a), 'push', '-q', '-u', 'origin', BRANCH);

    // A fix to the PR, pushed from elsewhere.
    const other = path.join(ws, 'other');
    git(ws, 'clone', '-q', '-b', BRANCH, origin, other);
    const fix = commit(other, 'fix.txt');
    git(other, 'push', '-q', 'origin', BRANCH);

    const b = task('PROJ-61', mode);
    const held = await prepare(ws, b, ['PROJ-60']);
    assert.ok(!held.ok && held.blocked![0]!.kind === 'branch_taken', JSON.stringify(held));
    assert.match(held.blocked![0]!.problem, /task PROJ-60; the group's tasks share it one after another/);

    const second = await prepare(ws, b);
    assert.ok(second.ok, JSON.stringify(second));
    assert.deepEqual(second.starts, { api: fix }, "from origin's, with the fix");
    const joined = { ...b, starts: second.starts! };
    fs.writeFileSync(path.join(dirOf(b), 'b.txt'), 'b\n');
    const repos = taskRepos({ workspace: ws, layout, state: joined, config: CONFIG, names: ['api'] });
    assert.equal(repos[0]!.target, 'main', 'its PR goes into the base');
    const diff = await taskDiff(repos);
    assert.match(diff.text, /b\.txt/);
    assert.doesNotMatch(diff.text, /a\.txt|fix\.txt/, "not the earlier task's work");
    const again = await prepare(ws, joined);
    assert.ok(again.ok && again.repos[0]!.status === 'ready' && !again.starts, 'prepared again, it stays where it joined, its work unsaved or not');
    if (mode === 'worktree') assert.equal(git(dirOf(a), 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD', "the earlier task's worktree let go of the branch");
  });
}

test('group branch: commits kept local are gone on from; uncommitted work, a fork of origin and a branch gone from origin are yours to settle', async () => {
  const { ws, api, origin } = withOrigin();
  assert.ok((await prepare(ws, task('PROJ-60'))).ok);
  const local = commit(api, 'a.txt');
  fs.writeFileSync(path.join(api, 'wip.txt'), 'mine');
  const dirty = await prepare(ws, task('PROJ-61'));
  assert.ok(!dirty.ok && dirty.blocked![0]!.kind === 'dirty', 'what is not committed would go into the next commit');
  fs.rmSync(path.join(api, 'wip.txt'));
  const next = await prepare(ws, task('PROJ-61'));
  assert.ok(next.ok, JSON.stringify(next));
  assert.deepEqual(next.starts, { api: local });

  git(api, 'push', '-q', '-u', 'origin', BRANCH);
  const other = path.join(ws, 'other');
  git(ws, 'clone', '-q', '-b', BRANCH, origin, other);
  commit(other, 'theirs.txt');
  git(other, 'push', '-q', 'origin', BRANCH);
  commit(api, 'ours.txt');
  const apart = await prepare(ws, task('PROJ-62'));
  assert.ok(!apart.ok);
  assert.match(apart.blocked![0]!.problem, /each have commits the other does not/);

  git(origin, 'branch', '-D', BRANCH);
  const gone = await prepare(ws, task('PROJ-62'));
  assert.ok(!gone.ok);
  assert.match(gone.blocked![0]!.problem, /origin has no feat\/PROJ-59-billing any more/);
  git(api, 'switch', '-q', 'main');
  git(api, 'branch', '-q', '-D', BRANCH);
  const anew = await prepare(ws, task('PROJ-62'));
  assert.ok(anew.ok, JSON.stringify(anew));
  assert.deepEqual(anew.starts, { api: git(api, 'rev-parse', 'main') }, 'started again from the base');
  assert.equal(await new GitRepo(api).branch(), BRANCH);
});

test("group branch: a task's section joins the PR's description once, and what others wrote stays", () => {
  const one = withTaskSection({ body: '', taskId: 'CP-1', title: 'feat: one', section: '## What\n\nOne costs $& more.' });
  const edited = `A note of mine.\n\n${one}`;
  const two = withTaskSection({ body: edited, taskId: 'CP-12', title: 'feat: two', section: '## What\n\nTwo.' });
  assert.match(two, /^A note of mine\.\n\n<!-- task CP-1 -->\n# feat: one[\s\S]*One costs \$& more\.[\s\S]*<!-- \/task CP-1 -->\n\n<!-- task CP-12 -->\n# feat: two/);
  const redone = withTaskSection({ body: two, taskId: 'CP-1', title: 'feat: one', section: 'Again.' });
  assert.equal(redone.match(/<!-- task CP-1 -->/g)!.length, 1, 'in place of the one it had');
  assert.match(redone, /Again\.[\s\S]*Two\./);
  const full = withTaskSection({ body: 'x'.repeat(59000), taskId: 'CP-3', title: 'feat: three', section: 'y'.repeat(5000) });
  assert.ok(full.length < 60000 && full.includes('# feat: three'), 'no room: its title alone');
});

test('group branch: two tasks of a group make one branch and one PR, the second waiting for the first', { skip: process.platform === 'win32' }, async () => {
  const ws = workspace(['api'], 'pipeline: [planner, developer, reviewer]\nrepos:\n  api: {}\ngroups:\n  billing: { type: story, label: Billing, jira: PROJ-59, oneBranch: true }\n');
  const api = path.join(ws, 'api');
  const origin = path.join(ws, 'api-origin.git');
  git(ws, 'init', '-q', '--bare', origin);
  git(api, 'remote', 'add', 'origin', origin);
  git(api, 'push', '-q', 'origin', 'main');
  // gh with one PR, whose description it keeps.
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-gh-'));
  fs.writeFileSync(
    path.join(bin, 'gh'),
    `#!/bin/sh
echo "$@" >> "$FAKE_STATE/gh.log"
url=https://github.com/acme/api/pull/7
for last; do :; done
case "$1 $2 $*" in
  "pr view "*"--json body"*) cat "$FAKE_STATE/body.md";;
  "pr view "*) test -f "$FAKE_STATE/body.md" && echo $url || exit 1;;
  "pr create "*) while [ "$1" != --body-file ]; do shift; done; cp "$2" "$FAKE_STATE/body.md"; echo $url;;
  "pr edit "*) cp "$last" "$FAKE_STATE/body.md";;
esac
`,
    { mode: 0o755 }
  );
  const h = await harness(ws, { FAKE_REPOS: 'api', PATH: `${bin}${path.delimiter}${process.env.PATH}` });
  try {
    const a = (await h.engine.start({ text: 'Billing maths', auto: true, group: 'billing' })).taskId;
    const b = (await h.engine.start({ text: 'Billing play', auto: true, group: 'billing' })).taskId;
    let s = await runTask(h.engine, a);
    assert.equal(s.checkpoint && s.checkpoint.id, 'confirm-push', JSON.stringify(h.engine.lastError(a)));
    assert.equal(git(api, 'branch', '--show-current'), BRANCH);

    h.engine.runHere(b);
    const why = await waitFor(() => h.engine.queued(b));
    assert.match(why, new RegExp(`^${a} is not finished, and the tasks of "Billing" share one branch \\(${BRANCH}\\)`));
    assert.equal(await h.engine.canUseWorktree(b), false, 'a worktree of its own would not free the shared branch');
    await assert.rejects(h.engine.useWorktree(b), /share one branch/);

    await h.engine.answer({ taskId: a, checkpointId: 'confirm-push', option: 'push', args: { confirmed: true } });
    // The next one's work is its own, once the first is out of the way.
    setChildEnv({ ...getChildEnv(), FAKE_DEV_FILES: JSON.stringify({ 'play.txt': 'play\n' }) });
    s = await waitFor(async () => {
      const x = await h.engine.svc.state(b);
      return !h.engine.isRunning(b) && x.status === 'waiting' ? x : null;
    }, 60000);
    assert.equal((await h.engine.svc.state(a)).outcome, 'published', JSON.stringify(h.engine.lastError(a)));
    assert.equal(s.checkpoint!.id, 'confirm-push', JSON.stringify(h.engine.lastError(b)));
    const tipOfA = git(origin, 'rev-parse', BRANCH);
    assert.deepEqual(s.starts, { api: tipOfA });
    const ctx = await h.engine.checkpointContext(s, s.checkpoint!);
    assert.deepEqual(ctx.repos!.map((r) => [r.branch, r.base, r.files]), [[BRANCH, 'main', 1]], 'what the push adds to the PR');
    const patch = fs.readFileSync(path.join(h.engine.svc.dir(b), 'reviews', 'r1', 'diff.patch'), 'utf8');
    assert.ok(patch.includes('play.txt') && !patch.includes('feature.txt'), "the reviewer reads this task's work alone");
    const prompts = h.outputs.filter((o) => o.taskId === b && o.item.type === 'prompt').map((o) => text((o.item as { text?: unknown }).text));
    assert.ok(prompts.every((p) => p.includes(`Its tasks share one branch, ${BRANCH}`)), 'every agent hears it');
    assert.ok(prompts.some((p) => /Leave baseBranch out/.test(p)), 'the planner too');

    await h.engine.answer({ taskId: b, checkpointId: 'confirm-push', option: 'push', args: { confirmed: true } });
    s = await waitFor(async () => {
      const x = await h.engine.svc.state(b);
      return !h.engine.isRunning(b) && x.status === 'done' ? x : null;
    }, 60000);
    assert.deepEqual(s.prs, { api: 'https://github.com/acme/api/pull/7' });
    assert.equal(git(origin, 'rev-list', '--count', `main..${BRANCH}`), '2', 'a commit per task');
    const gh = fs.readFileSync(path.join(h.state, 'gh.log'), 'utf8');
    assert.equal((gh.match(/^pr create/gm) || []).length, 1);
    assert.match(gh, /^pr create --draft --base main --head feat\/PROJ-59-billing --title feat: Billing \(PROJ-59\)/m);
    const body = fs.readFileSync(path.join(h.state, 'body.md'), 'utf8');
    for (const id of [a, b]) assert.equal(body.split(`<!-- task ${id} -->`).length, 2, `a section for ${id}`);
    assert.equal(only(await h.engine.svc.events(b), 'branch_joined').length, 1);
  } finally {
    h.hooks.dispose();
  }
});
