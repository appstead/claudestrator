// What the engine does when the account's usage limit is used up, and when too many tasks would run at once.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { statuslineSnapshot } from '../src/env';
import * as view from '../src/view';
import { git, workspace, harness, waitFor } from './helpers/e2e';
import { getChildEnv, setChildEnv } from '../src/git';

test('limits: no agent starts while Claude Code reports the account limit as used up', async () => {
  const ws = workspace(['api'], 'repos:\n  api: {}\n');
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    const resetsAt = Math.round(Date.now() / 1000) + 3600;
    h.engine.limits = { fiveHour: { pct: 100, resetsAt, status: 'rejected' }, sevenDay: { pct: 40, resetsAt: resetsAt + 86400, status: 'allowed' }, at: Date.now() };
    const { taskId } = await h.engine.start({ text: 'Do a thing' });
    h.engine.launch(taskId);
    const err = await waitFor(async () => h.engine.lastError(taskId));
    assert.equal(err.code, 'limit_reached');
    assert.match(err.message, /5-hour limit is used up until .*; resume the task then/);
    assert.ok(!fs.existsSync(path.join(h.state, 'calls.ndjson')), 'no Claude Code session was started');

    // Once the window has reset, the same task runs.
    h.engine.limits = { fiveHour: { pct: 100, resetsAt: Math.round(Date.now() / 1000) - 1, status: 'rejected' }, sevenDay: undefined, at: Date.now() };
    const s = await h.engine.run(taskId);
    assert.equal(s!.checkpoint!.id, 'approve-plan');
  } finally {
    h.hooks.dispose();
  }
});

test("limits: one account's used-up window does not hold back agents of another", async () => {
  const ws = workspace(['api'], 'repos:\n  api: {}\n');
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    const opts = (h.engine.runner as unknown as { opts: { env: () => NodeJS.ProcessEnv } }).opts;
    opts.env = () => ({ CLAUDE_CONFIG_DIR: '/accounts/work' });
    const resetsAt = Math.round(Date.now() / 1000) + 3600;
    h.engine.limits = { fiveHour: { pct: 100, resetsAt, status: 'rejected' }, sevenDay: undefined, at: Date.now() };
    // You switch to your other account in the header.
    opts.env = () => ({ CLAUDE_CONFIG_DIR: '/accounts/personal' });
    const limitsNow = () => h.engine.limits;
    assert.equal(limitsNow(), null);
    const { taskId } = await h.engine.start({ text: 'Do a thing' });
    const s = await h.engine.run(taskId);
    assert.equal(s!.checkpoint!.id, 'approve-plan', JSON.stringify(h.engine.lastError(taskId)));
    opts.env = () => ({ CLAUDE_CONFIG_DIR: '/accounts/work' });
    assert.equal(limitsNow()!.fiveHour!.status, 'rejected', 'the first account still waits for its reset');
  } finally {
    h.hooks.dispose();
  }
});

test('limits: limits.parallelTasks keeps one more task from starting', async () => {
  const ws = workspace(['api'], 'repos:\n  api: {}\ngit: { mode: worktree }\nlimits: { parallelTasks: 1 }\n');
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    const a = (await h.engine.start({ text: 'First thing' })).taskId;
    const b = (await h.engine.start({ text: 'Second thing' })).taskId;
    h.engine.running.add(a);
    await assert.rejects(h.engine.run(b), (e: Error & { code?: string }) => e.code === 'busy' && /limits\.parallelTasks \(1\)/.test(e.message));
    const held = (await view.detail(h.engine, b)).why;
    assert.equal(held[0]!.code, 'ready');
    assert.deepEqual(held.slice(1), [{ code: 'busy', text: `A Resume now would wait in the queue: ${a} is running, as many tasks as limits.parallelTasks (1) allows.` }], 'why it would not start, in the words the run refuses with');

    const resetsAt = Math.round(Date.now() / 1000) + 3600;
    h.engine.limits = { fiveHour: { pct: 100, resetsAt, status: 'rejected' }, sevenDay: undefined, at: Date.now() };
    assert.deepEqual((await view.detail(h.engine, b)).why.map((r) => r.code), ['ready', 'usage_limit', 'busy'], 'and the used-up window');
    h.engine.limits = null;
    h.engine.running.delete(a);
    assert.deepEqual((await view.detail(h.engine, b)).why.map((r) => r.code), ['ready'], 'with room again nothing holds it');
    const s = await h.engine.run(b);
    assert.equal(s!.checkpoint!.id, 'approve-plan', 'with room again it runs');
  } finally {
    h.hooks.dispose();
  }
});

test("limits: the status line's snapshots are looked for no more than every few seconds", async () => {
  const account = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-acct-'));
  fs.mkdirSync(path.join(account, 'statusline'));
  const write = (pct: number): void => fs.writeFileSync(path.join(account, 'statusline', 's1.json'), JSON.stringify({ five_hour: { used_percentage: pct, resets_at: 1900000000 }, updated_at: 1800000000 }));
  write(10);
  const t = 1_000_000;
  assert.equal((await statuslineSnapshot(account, t))!.fiveHour!.pct, 10);
  write(55);
  assert.equal((await statuslineSnapshot(account, t + 1000))!.fiveHour!.pct, 10, 'a refresh a second later reads nothing');
  assert.equal((await statuslineSnapshot(account, t + 6000))!.fiveHour!.pct, 55, 'a few seconds later it looks again');
});

test('limits: two tasks started together in branch mode: one runs, the other waits for it, named', async () => {
  const ws = workspace(['api'], 'repos:\n  api: {}\ngit: { mode: branch }\n');
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    const a = (await h.engine.start({ text: 'First thing' })).taskId;
    const b = (await h.engine.start({ text: 'Second thing' })).taskId;
    const outcomes = await Promise.allSettled([h.engine.run(a), h.engine.run(b)]);
    const refused = outcomes.flatMap((o, i) => (o.status === 'rejected' ? [{ id: [a, b][i]!, error: o.reason as Error & { code?: string } }] : []));
    assert.equal(refused.length, 1, `one runs: ${JSON.stringify(refused.map((r) => r.error.message))}`);
    const ran = refused[0]!.id === a ? b : a;
    assert.equal(refused[0]!.error.code, 'busy');
    assert.match(refused[0]!.error.message, new RegExp(`^${ran} is running and branch mode shares your checkouts`), 'it names the one that runs');
  } finally {
    h.hooks.dispose();
  }
});

/** Starts `a` and `b` together, as two clicks do: the one held back is queued, with what holds it and its card then. */
async function launchTogether(h: Awaited<ReturnType<typeof harness>>, a: string, b: string) {
  const queued = new Map<string, { why: string; card: Promise<view.Card> }>();
  h.engine.on('changed', (id: string) => {
    const why = h.engine.queued(id);
    if (why && !queued.has(id)) queued.set(id, { why, card: h.engine.svc.state(id).then((state) => view.summary(h.engine, { taskId: id, state })) });
  });
  h.engine.launch(a);
  h.engine.launch(b);
  const held = await waitFor(() => [...queued.keys()][0]);
  return { held, ran: held === a ? b : a, why: queued.get(held)!.why, card: await queued.get(held)!.card };
}

test('limits: a task held back in branch mode waits in the queue, not failed, and starts by itself once the other ends', async () => {
  const ws = workspace(['api'], 'repos:\n  api: {}\ngit: { mode: branch }\n');
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    const a = (await h.engine.start({ text: 'First thing' })).taskId;
    const b = (await h.engine.start({ text: 'Second thing' })).taskId;
    const { held, ran, why, card } = await launchTogether(h, a, b);
    assert.equal(why, `${ran} is running and branch mode shares your checkouts`);
    assert.deepEqual([card.status.key, card.status.label, card.status.resumable, card.queued, card.error], ['queued', 'Queued', false, why, null], 'queued, not Run failed');
    const at = async (id: string) => !h.engine.isRunning(id) && (await h.engine.svc.state(id)).checkpoint?.id;
    assert.equal(await waitFor(() => at(ran)), 'approve-plan');
    assert.equal(await waitFor(() => at(held)), 'approve-plan', 'it ran by itself once the other waited for you');
    assert.equal(h.engine.queued(held), null);
    assert.equal(h.engine.lastError(held), null, 'it never failed');
  } finally {
    h.hooks.dispose();
  }
});

test('limits: a queued task that you stop leaves the queue, and does not start once the other ends', async () => {
  const ws = workspace(['api'], 'repos:\n  api: {}\ngit: { mode: branch }\n');
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    const a = (await h.engine.start({ text: 'First thing' })).taskId;
    const b = (await h.engine.start({ text: 'Second thing' })).taskId;
    const { held, ran } = await launchTogether(h, a, b);
    await h.engine.stop(held);
    assert.equal(h.engine.queued(held), null);
    assert.equal((await view.summary(h.engine, { taskId: held, state: await h.engine.svc.state(held) })).status.key, 'stopped');
    await waitFor(async () => !h.engine.isRunning(ran) && (await h.engine.svc.state(ran)).checkpoint?.id === 'approve-plan');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(h.engine.isRunning(held), false);
    const s = await h.engine.svc.state(held);
    assert.deepEqual([s.status, s.phase], ['stopped', 'intake'], 'it stays where you stopped it');
  } finally {
    h.hooks.dispose();
  }
});

test('limits: a task queued for the checkouts starts at once in worktrees of its own when you say so, and leaves the checkout alone', async () => {
  const ws = workspace(['api'], 'pipeline: [developer]\nrepos:\n  api: {}\ngit: { mode: branch }\n');
  const h = await harness(ws, { FAKE_REPOS: 'api', FAKE_HANG: 'developer' });
  const env = getChildEnv();
  try {
    const a = (await h.engine.start({ text: 'First thing', auto: true })).taskId;
    const b = (await h.engine.start({ text: 'Second thing', auto: true })).taskId;
    h.engine.launch(a);
    await waitFor(() => h.engine.sessions.has(a));
    setChildEnv({ ...env, FAKE_HANG: '' });
    const checkout = git(path.join(ws, 'api'), 'branch', '--show-current').trim();
    h.engine.launch(b);
    await waitFor(() => h.engine.queued(b));
    assert.equal((await view.detail(h.engine, b)).canUseWorktree, true);

    await h.engine.useWorktree(b);
    assert.equal(h.engine.queued(b), null);
    assert.equal(await waitFor(async () => !h.engine.isRunning(b) && (await h.engine.svc.state(b)).checkpoint?.id), 'confirm-push');
    assert.equal(h.engine.isRunning(a), true, 'beside the other, which still runs');
    const s = await h.engine.svc.state(b);
    assert.equal(s.gitMode, 'worktree');
    assert.ok(fs.existsSync(h.engine.layout.worktree(b, 'api')));
    assert.equal(git(path.join(ws, 'api'), 'branch', '--show-current').trim(), checkout);
    const d = await view.detail(h.engine, b);
    assert.equal(d.canUseWorktree, false);
    assert.ok(d.events.some((e) => /You moved the task to worktrees/.test(e.text)));
    await assert.rejects(h.engine.useWorktree(b), /does not wait in the queue/);
  } finally {
    setChildEnv(env);
    await h.engine.stopAll();
    h.hooks.dispose();
  }
});

test('limits: worktrees of a queued task start from the branch you pick, over the one its plan has', async () => {
  const ws = workspace(['api'], 'pipeline: [planner, developer]\nrepos:\n  api: {}\ngit: { mode: branch }\n');
  const api = path.join(ws, 'api');
  const origin = path.join(ws, 'origin.git');
  git(ws, 'init', '-q', '--bare', origin);
  git(api, 'remote', 'add', 'origin', origin);
  git(api, 'push', '-q', 'origin', 'main');
  git(api, 'switch', '-q', '-c', 'release/2.x');
  fs.writeFileSync(path.join(api, 'release.ts'), 'export const v = 2;\n');
  git(api, 'add', '.');
  git(api, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'release');
  git(api, 'push', '-q', 'origin', 'release/2.x');
  git(api, 'switch', '-q', 'main');
  const h = await harness(ws, { FAKE_REPOS: 'api', FAKE_PLAN_BASE: 'main' });
  try {
    const { taskId } = await h.engine.start({ text: 'Second thing' });
    // Planned and waiting for you; then another task takes the checkouts before you approve.
    await h.engine.run(taskId);
    assert.equal((await h.engine.svc.state(taskId)).repos[0]!.baseBranch, 'main');
    const a = (await h.engine.start({ text: 'First thing' })).taskId;
    h.engine.running.add(a);
    await h.engine.answer({ taskId, checkpointId: 'approve-plan', option: 'approve', args: {} });
    await waitFor(() => h.engine.queued(taskId));

    await assert.rejects(h.engine.useWorktree(taskId, { api: 'release/9.x' }), /origin has no branch release\/9\.x in api/);
    assert.ok(h.engine.queued(taskId), 'a branch that is not there leaves it waiting');
    await assert.rejects(h.engine.useWorktree(taskId, { api: '--force' }), /is not a branch name/);
    await assert.rejects(h.engine.useWorktree(taskId, { web: 'main' }), /starts no branch in a repo "web"/);
    assert.deepEqual(await h.engine.repoStarts(taskId), [{ repo: 'api', base: 'main', branches: ['main', 'release/2.x'] }]);
    await h.engine.useWorktree(taskId, { api: 'release/2.x' });
    assert.equal(await waitFor(async () => !h.engine.isRunning(taskId) && (await h.engine.svc.state(taskId)).checkpoint?.id), 'confirm-push');
    const s = await h.engine.svc.state(taskId);
    assert.deepEqual([s.gitMode, s.baseBranches, s.repos[0]!.baseBranch], ['worktree', { api: 'release/2.x' }, 'release/2.x']);
    assert.ok(fs.existsSync(path.join(h.engine.layout.worktree(taskId, 'api'), 'release.ts')), "the worktree has the picked branch's code");
    assert.equal(git(api, 'branch', '--show-current').trim(), 'main');
    assert.deepEqual((await h.engine.checkpointContext(s, s.checkpoint!)).repos!.map((r) => r.base), ['release/2.x'], 'and its PR goes into it');
    h.engine.running.delete(a);
  } finally {
    h.hooks.dispose();
  }
});

/** Two tasks in branch mode, `held` queued behind one that only looks as if it ran: it goes on once `free` is called. */
async function heldTask(repos: string[], { base }: { base?: string } = {}) {
  const ws = workspace(repos, `pipeline: [planner, developer]\nrepos:\n${repos.map((r) => `  ${r}: {}\n`).join('')}git: { mode: branch }\n`);
  for (const name of repos) {
    git(ws, 'init', '-q', '--bare', path.join(ws, `${name}.git`));
    git(path.join(ws, name), 'remote', 'add', 'origin', path.join(ws, `${name}.git`));
    git(path.join(ws, name), 'push', '-q', 'origin', 'main', 'main:release/2.x', `main:only-${name}`);
  }
  const h = await harness(ws, { FAKE_REPOS: repos.join(',') });
  const a = (await h.engine.start({ text: 'First thing' })).taskId;
  const held = (await h.engine.start({ text: 'Second thing', ...(base && { base }) })).taskId;
  h.engine.running.add(a);
  h.engine.launch(held);
  await waitFor(() => h.engine.queued(held));
  return { ws, h, held, free: () => void h.engine.running.delete(a) };
}

test('limits: a move to worktrees that cannot be recorded leaves the task in the queue; two clicks start it once', async () => {
  const { h, held, free } = await heldTask(['api']);
  try {
    const why = h.engine.queued(held);
    const dispatch = h.engine.dispatch.bind(h.engine);
    h.engine.dispatch = async (id, body) => {
      if (body.type === 'worktree_chosen') throw new Error('the disk is full');
      return dispatch(id, body);
    };
    await assert.rejects(h.engine.useWorktree(held), /the disk is full/);
    assert.equal(h.engine.queued(held), why, 'it waits on, for the same');
    assert.equal((await h.engine.svc.state(held)).gitMode, 'branch');

    h.engine.dispatch = dispatch;
    const clicks = await Promise.allSettled([h.engine.useWorktree(held), h.engine.useWorktree(held)]);
    assert.deepEqual(clicks.map((c) => c.status).sort(), ['fulfilled', 'rejected']);
    assert.equal(h.engine.queued(held), null, 'the second click does not queue the running task again');
    await waitFor(async () => !h.engine.isRunning(held) && (await h.engine.svc.state(held)).checkpoint);
    const events = await h.engine.svc.events(held);
    assert.equal(events.filter((e) => e.type === 'worktree_chosen').length, 1);
    assert.equal(events.filter((e) => e.type === 'stage_started').length, 1, 'one run');
  } finally {
    free();
    h.hooks.dispose();
  }
});

test('limits: a branch-mode task held by the cap alone is not offered worktrees: they would not start it', async () => {
  const ws = workspace(['api'], 'pipeline: [planner]\nrepos:\n  api: {}\ngit: { mode: branch }\nlimits: { parallelTasks: 1 }\n');
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    const a = (await h.engine.start({ text: 'First thing' })).taskId;
    const b = (await h.engine.start({ text: 'Second thing' })).taskId;
    h.engine.running.add(a);
    h.engine.launch(b);
    assert.match(await waitFor(() => h.engine.queued(b)), /limits\.parallelTasks/);
    assert.equal((await view.detail(h.engine, b)).canUseWorktree, false);
    await h.engine.stop(b);
    h.engine.running.delete(a);
  } finally {
    h.hooks.dispose();
  }
});

test('limits: a task stopped while the queue weighs it does not start', async () => {
  const { h, held, free } = await heldTask(['api']);
  try {
    // The queue is looked at as another run ends; the stop lands while it reads whether something still holds the task.
    const other = (await h.engine.start({ text: 'Third thing' })).taskId;
    await h.engine.stop(other);
    const real = h.engine.svc.runningElsewhere.bind(h.engine.svc);
    let stopped = false;
    const starts: string[] = [];
    free();
    h.engine.svc.runningElsewhere = async () => {
      const r = await real();
      if (starts.includes(other) && !h.engine.isRunning(other) && !stopped) {
        stopped = true;
        await h.engine.stop(held);
      }
      return r;
    };
    const add = h.engine.running.add.bind(h.engine.running);
    h.engine.running.add = (id) => (starts.push(id), add(id));
    await h.engine.run(other);
    await waitFor(() => stopped);
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(starts, [other], 'no run of it began');
    assert.equal(h.engine.lastError(held), null);
    assert.deepEqual([(await h.engine.svc.state(held)).status, (await h.engine.svc.state(held)).phase], ['stopped', 'intake']);
  } finally {
    h.hooks.dispose();
  }
});

test('limits: each repo starts from the branch picked for it, over the one chosen for the whole task; the planner is told', async () => {
  const { ws, h, held, free } = await heldTask(['api', 'web', 'app'], { base: 'release/2.x' });
  try {
    assert.deepEqual(await h.engine.repoStarts(held), [
      { repo: 'api', base: 'release/2.x', branches: ['release/2.x', 'main', 'only-api'] },
      { repo: 'web', base: 'release/2.x', branches: ['release/2.x', 'main', 'only-web'] },
      { repo: 'app', base: 'release/2.x', branches: ['release/2.x', 'main', 'only-app'] },
    ], 'each its own branches, where it would start first');
    const review = { ...(await h.engine.svc.state(held)), source: { kind: 'pr' as const, forge: 'github' as const, host: 'github.com', project: 'acme/api', number: 1 } };
    const state = h.engine.svc.state.bind(h.engine.svc);
    h.engine.svc.state = async () => review;
    assert.deepEqual(await h.engine.repoStarts(held), [], "a pull request's review starts at the pull request");
    await assert.rejects(h.engine.useWorktree(held, { api: 'main' }), /starts no branch in a repo "api"/);
    h.engine.svc.state = state;
    await assert.rejects(h.engine.useWorktree(held, { api: 'only-api', web: 'only-api' }), /origin has no branch only-api in web/);
    await h.engine.useWorktree(held, { api: 'only-api', web: 'main' });
    await waitFor(async () => !h.engine.isRunning(held) && (await h.engine.svc.state(held)).checkpoint?.id === 'approve-plan');
    const s = await h.engine.svc.state(held);
    assert.deepEqual(s.repos.map((r) => [r.name, r.baseBranch]), [['api', 'only-api'], ['web', 'main'], ['app', 'release/2.x']]);
    const d = await view.detail(h.engine, held);
    assert.ok(d.events.some((e) => /worktrees of its own, from only-api in api, main in web,/.test(e.text)));
    const planner = await h.engine.svc.readTranscript({ taskId: held, key: d.steps.find((x) => x.agent === 'planner')!.key! });
    const prompt = JSON.stringify(planner.find((i) => i.type === 'prompt'));
    assert.match(prompt, /in these repos: only-api in api, main in web\. /);
    assert.match(prompt, /The user chose release\/2\.x for this task to start from, in each other repo/);
    assert.equal(git(path.join(ws, 'api'), 'branch', '--show-current').trim(), 'main');
  } finally {
    free();
    h.hooks.dispose();
  }
});

test('limits: a queued task whose branch is made already is not offered worktrees', async () => {
  const ws = workspace(['api'], 'pipeline: [developer]\nrepos:\n  api: {}\ngit: { mode: branch }\n');
  const h = await harness(ws, { FAKE_REPOS: 'api', FAKE_HANG: 'developer' });
  try {
    const a = (await h.engine.start({ text: 'First thing', auto: true })).taskId;
    const b = (await h.engine.start({ text: 'Second thing', auto: true })).taskId;
    h.engine.launch(b);
    await waitFor(() => h.engine.sessions.has(b));
    await h.engine.stop(b);
    await waitFor(() => !h.engine.isRunning(b));
    h.engine.launch(a);
    await waitFor(() => h.engine.sessions.has(a));
    await h.engine.resume(b);
    await waitFor(() => h.engine.queued(b));
    assert.equal((await view.detail(h.engine, b)).canUseWorktree, false);
    await assert.rejects(h.engine.useWorktree(b), /api has the branch .* already/);
    assert.ok(h.engine.queued(b), 'it waits on');
    assert.equal((await h.engine.svc.state(b)).gitMode, 'branch');
  } finally {
    await h.engine.stopAll();
    h.hooks.dispose();
  }
});

test('limits: with limits.parallelTasks reached, one more task waits in the queue and runs once there is room', async () => {
  const ws = workspace(['api'], 'repos:\n  api: {}\ngit: { mode: worktree }\nlimits: { parallelTasks: 1 }\n');
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    const a = (await h.engine.start({ text: 'First thing' })).taskId;
    const b = (await h.engine.start({ text: 'Second thing' })).taskId;
    const { held, ran, why } = await launchTogether(h, a, b);
    assert.equal(why, `${ran} is running, as many tasks as limits.parallelTasks (1) allows`);
    assert.equal(await h.engine.canUseWorktree(held), false, 'worktrees already: the cap holds it');
    assert.equal(await waitFor(async () => !h.engine.isRunning(held) && (await h.engine.svc.state(held)).checkpoint?.id), 'approve-plan');
    assert.equal(h.engine.lastError(held), null);
  } finally {
    h.hooks.dispose();
  }
});

test("limits: a status line snapshot's fields of another type are not read; a usage that is no number is none", async () => {
  const account = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-acct-odd-'));
  fs.mkdirSync(path.join(account, 'statusline'));
  const file = path.join(account, 'statusline', 's1.json');
  fs.writeFileSync(file, JSON.stringify({ five_hour: { used_percentage: 'lots', resets_at: 1 }, seven_day: { used_percentage: 40.4, resets_at: 'soon' }, updated_at: 'now', model: { id: 'x' }, effort: 3 }));
  const mtime = fs.statSync(file).mtimeMs;
  assert.deepEqual(await statuslineSnapshot(account, 1_000_000), { fiveHour: undefined, sevenDay: { pct: 40, resetsAt: undefined }, at: mtime, source: 'statusline' });
  fs.writeFileSync(file, JSON.stringify({ five_hour: 'full' }));
  assert.equal(await statuslineSnapshot(account, 1_010_000), null, 'nothing it can show');
});
