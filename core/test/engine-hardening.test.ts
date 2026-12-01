// What the engine keeps right when things go wrong around it: a budget shared by a group, a comment that cannot be
// posted, Stop with several things running, a run whose end fails to let go, a question asked by one member of a group.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { Engine, type EngineOptions } from '../src/engine';
import { CLI_FLAGS, harness, only, workspace } from './helpers/e2e';

const TASK = { input: 'x', auto: false, pipeline: { mode: 'auto' as const, stages: [], reviewLoop: null }, config: { limits: { reviewRounds: 1, gateAttempts: 1 }, repos: {}, context: [], git: { mode: 'branch' as const } } };

/** An engine over an empty workspace with this config, no agent runner and no guard server. */
function bare(configYaml = '', opts: Partial<EngineOptions> = {}): Engine {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cs-hard-')));
  fs.mkdirSync(path.join(ws, 'api'));
  fs.mkdirSync(path.join(ws, '.claudestrator'));
  fs.writeFileSync(path.join(ws, '.claudestrator', 'config.yaml'), configYaml);
  return new Engine({ workspace: ws, home: ws, runner: {} as EngineOptions['runner'], hooks: {} as EngineOptions['hooks'], ...opts });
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

test('engine: a run whose lease cannot be let go still ends here, and the task runs again', async () => {
  const ws = workspace(['api'], 'repos:\n  api: {}\n');
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  const logs: string[] = [];
  h.engine.on('log', (l: { message: string }) => logs.push(l.message));
  const take = h.engine.svc.takeLease.bind(h.engine.svc);
  h.engine.svc.takeLease = async (id) => {
    const lease = await take(id);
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
