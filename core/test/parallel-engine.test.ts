// End to end: a scenario's Parallel runs its reviewers at the same time, each in its own session, and a Branch after
// them runs only when its condition holds.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { workspace, harness, only, runTask } from './helpers/e2e';

const SCENARIO = `agents:
  security: { extends: reviewer, description: Security only }
  docs: { extends: developer, description: Writes the docs }
scenarios:
  ship:
    label: Ship
    agents:
      - developer
      - parallel: [reviewer, security]
      - branch:
          on: security
          if: { verdict: changes_requested }
          then: [docs]
`;

test('engine: the reviewers of a Parallel work at once, and the review loop judges both', async () => {
  const ws = workspace(['api'], SCENARIO);
  const h = await harness(ws, { FAKE_REPOS: 'api', FAKE_REVIEW: 'fail-once' });
  try {
    const { taskId } = await h.engine.start({ text: 'Add the feature --repos api', scenario: 'ship' });
    const s = await runTask(h.engine, taskId);
    assert.equal(s.checkpoint && s.checkpoint.id, 'confirm-push', JSON.stringify(s.checkpoint || h.engine.lastError(taskId)));

    const events = await h.engine.svc.events(taskId);
    const steps = events.filter((e) => e.type === 'stage_started' || e.type === 'stage_completed').map((e) => `${e.type === 'stage_started' ? '>' : '<'}${(e as { agent: string }).agent}`);
    // Round 1: both start before either ends; one of them asks for a fix, so the developer and both reviewers go again.
    const firstEnd = steps.findIndex((x) => x === '<reviewer' || x === '<security');
    assert.ok(steps.slice(0, firstEnd).includes('>reviewer') && steps.slice(0, firstEnd).includes('>security'), steps.join(' '));
    assert.equal(only(events, 'stage_started').filter((e) => e.agent === 'developer').length, 2, 'one fix round');
    assert.equal(only(events, 'stage_started').filter((e) => e.agent === 'security').length, 2);
    // Both approve in the end: the branch on security's changes is not taken.
    assert.equal(only(events, 'stage_started').filter((e) => e.agent === 'docs').length, 0);
    assert.equal(h.engine.sessions.size, 0, 'no session is left open');
  } finally {
    h.hooks.dispose();
  }
});

test("engine: Deliver with its second reviewer turned on runs both reviewers at once, and the loop judges both", async () => {
  const ws = workspace(['api'], "agents:\n  appsec-reviewer: { enabled: true }\n");
  const h = await harness(ws, { FAKE_REPOS: 'api', FAKE_REVIEW: 'fail-once' });
  try {
    const { taskId } = await h.engine.start({ text: 'Add the feature', auto: true });
    const s = await runTask(h.engine, taskId);
    assert.equal(s.checkpoint && s.checkpoint.id, 'confirm-push', JSON.stringify(s.checkpoint || h.engine.lastError(taskId)));
    const events = await h.engine.svc.events(taskId);
    const steps = events.filter((e) => e.type === 'stage_started' || e.type === 'stage_completed').map((e) => `${e.type === 'stage_started' ? '>' : '<'}${(e as { agent: string }).agent}`);
    const firstEnd = steps.findIndex((x) => x === '<reviewer' || x === '<appsec-reviewer');
    assert.ok(steps.slice(0, firstEnd).includes('>reviewer') && steps.slice(0, firstEnd).includes('>appsec-reviewer'), steps.join(' '));
    assert.equal(only(events, 'stage_started').filter((e) => e.agent === 'appsec-reviewer').length, 2, 'it reviews again in the fix round');
  } finally {
    h.hooks.dispose();
  }
});

test('engine: a member of a group that hangs is stopped while the other one works, and the task shows both', async () => {
  const ws = workspace(['api'], SCENARIO);
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    const engine = h.engine;
    engine.stallMs = 300;
    // The other member works, and so does a step of the same name in another task (the same transcript key there),
    // with a question of its own waiting for you: none of it is this session's sign of work.
    const mate = engine.emitter('T-1', '0006-reviewer');
    const elsewhere = engine.emitter('T-2', '0007-security');
    const busy = setInterval(() => {
      mate({ type: 'text_delta', text: '.' });
      elsewhere({ type: 'text_delta', text: '.' });
    }, 50);
    engine.permissions.set('r-mate', { request: { requestId: 'r-mate', taskId: 'T-1', agent: 'reviewer', tool: 'Bash', input: {}, at: 0 }, resolve: () => {}, timer: setTimeout(() => {}, 0) });
    let interrupted = false;
    let end: (r: { ok: boolean; report: string }) => void = () => {};
    const turn = new Promise<{ ok: boolean; report: string }>((resolve) => (end = resolve));
    const session = { turn: () => turn, interrupt: async () => void ((interrupted = true), end({ ok: false, report: '' })) };
    const r = await engine.turnOf('T-1', session, { key: '0007-security', step: { agent: 'security' } });
    clearInterval(busy);
    engine.permissions.delete('r-mate');
    assert.ok(interrupted, 'its own silence counts, not the other member\'s or the other task\'s');
    assert.equal(r.ok, false);
    assert.match(r.error ?? '', /no sign of work/);

    engine.tracker.setMember({ taskId: 'T-1', member: 'reviewer', live: { phase: 'agent', text: 'reviewer is working', key: 'k1' } });
    engine.tracker.setMember({ taskId: 'T-1', member: 'security', live: { phase: 'agent', text: 'security is working', key: 'k2' } });
    assert.equal(engine.live('T-1')!.text, 'reviewer is working · security is working');
    engine.tracker.setMember({ taskId: 'T-1', member: 'reviewer', live: null });
    assert.equal(engine.live('T-1')!.text, 'security is working');
    engine.tracker.setMember({ taskId: 'T-1', member: 'security', live: null });
    assert.equal(engine.live('T-1'), null);
  } finally {
    h.hooks.dispose();
  }
});

test('engine: You approve after a Parallel shows every member\'s report under what to look at', async () => {
  const ws = workspace(['api'], SCENARIO.replace('      - parallel: [reviewer, security]\n', '      - parallel: [reviewer, security]\n      - approve: Read both reviews\n'));
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    const { taskId } = await h.engine.start({ text: 'Add the feature --repos api', scenario: 'ship' });
    const s = await runTask(h.engine, taskId);
    assert.equal(s.checkpoint && s.checkpoint.id, 'approve-step', JSON.stringify(s.checkpoint || h.engine.lastError(taskId)));
    assert.deepEqual(s.checkpoint!.options, ['approve', 'stop']);
    const ctx = await h.engine.checkpointContext(s, s.checkpoint);
    assert.match(ctx.text, /^\*\*Read both reviews\*\*/);
    assert.equal(ctx.text.split('\n\n---\n\n').length, 2, 'the reviewer\'s and security\'s');
  } finally {
    h.hooks.dispose();
  }
});

test('engine: a session of a parallel group that ends leaves the others their turn, their cost and their watch', async () => {
  const ws = workspace(['api'], SCENARIO);
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    const engine = h.engine;
    const ends: ((r: { ok: boolean; report: string }) => void)[] = [];
    const session = () => ({ turn: () => new Promise<{ ok: boolean; report: string }>((resolve) => ends.push(resolve)), interrupt: async () => {} });
    const first = engine.turnOf('T-1', session(), { key: '0006-reviewer', step: { agent: 'reviewer' } });
    const second = engine.turnOf('T-1', session(), { key: '0007-security', step: { agent: 'security' } });
    assert.deepEqual(engine.tracker.inTurn('T-1'), ['0006-reviewer', '0007-security']);
    ends[0]!({ ok: true, report: '' });
    await first;
    assert.deepEqual(engine.tracker.inTurn('T-1'), ['0007-security'], 'security still works on its turn');
    ends[1]!({ ok: true, report: '' });
    await second;
    assert.deepEqual(engine.tracker.inTurn('T-1'), []);

    engine.tracker.output({ taskId: 'T-1', key: '0006-reviewer', item: { type: 'turn_end', ok: true, costUsd: 0.5, turns: 1 }, at: 1 });
    engine.tracker.output({ taskId: 'T-1', key: '0007-security', item: { type: 'turn_end', ok: true, costUsd: 0.25, turns: 1 }, at: 1 });
    engine.tracker.output({ taskId: 'T-1', key: '0007-security', item: { type: 'usage', model: undefined, effort: undefined, ctxTokens: 1, tokens: 1, costUsd: 0.25 }, at: 1 });
    engine.tracker.sessionEnded('T-1', '0006-reviewer');
    assert.equal(engine.tracker.cost('T-1'), 0.25, 'its cost goes; the other one\'s stays');
    assert.deepEqual(Object.keys(engine.tracker.usage('T-1')), ['0007-security']);
    assert.equal(engine.tracker.lastActivity('T-1', '0007-security'), 1);
    engine.tracker.sessionEnded('T-1', '0007-security');
    assert.equal(engine.tracker.cost('T-1'), 0);
    assert.deepEqual(engine.tracker.usage('T-1'), {});
    assert.equal(engine.tracker.holds('T-1'), false);
  } finally {
    h.hooks.dispose();
  }
});

test('engine: a message goes to one agent of a parallel group, or to every one at work', async () => {
  const ws = workspace(['api'], SCENARIO);
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    const engine = h.engine;
    const got: string[] = [];
    const session = (key: string) => ({ req: { transcript: key }, send: (text: string) => got.push(`${key}: ${text}`) }) as unknown as Parameters<typeof engine.addSession>[1];
    assert.throws(() => engine.sendMessage('T-1', { text: 'hi' }), /No agent is running/);
    for (const key of ['0006-reviewer', '0007-security', '0008-audit']) engine.addSession('T-1', session(key));
    engine.tracker.turnStarted('T-1', '0006-reviewer');
    engine.tracker.turnStarted('T-1', '0007-security');

    engine.sendMessage('T-1', { text: 'read pay.ts', key: '0007-security' });
    assert.deepEqual(got.splice(0), ['0007-security: read pay.ts']);
    engine.sendMessage('T-1', { text: 'be brief' });
    assert.deepEqual(got.splice(0), ['0006-reviewer: be brief', '0007-security: be brief'], 'the one between turns gets none');
    assert.throws(() => engine.sendMessage('T-1', { text: 'x', key: '0008-audit' }), /not working right now/);
    assert.deepEqual(got, []);
  } finally {
    h.hooks.dispose();
  }
});

test('engine: a budget spent before a Parallel stops the task once, not with an error', async () => {
  const ws = workspace(['api'], `limits: { budgetUsd: 0.5 }
agents:
  security: { extends: reviewer, description: Security only }
scenarios:
  review:
    label: Review
    agents:
      - parallel: [reviewer, security]
`);
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    const { taskId } = await h.engine.start({ text: 'Review the feature', scenario: 'review' });
    // What an earlier session of the task spent: the budget is through before the group starts.
    await h.engine.svc.record(taskId, { type: 'agent_stopped', agent: 'intake', payload: { sessionId: 's-0', costUsd: 1, turns: 1 } });
    const s = await runTask(h.engine, taskId);
    assert.equal(s.status, 'stopped', JSON.stringify(h.engine.lastError(taskId)));
    assert.equal(h.engine.lastError(taskId) ?? null, null);
    const events = await h.engine.svc.events(taskId);
    assert.equal(only(events, 'stopped').length, 1);
    assert.equal(only(events, 'stage_started').length, 0, 'no member started');
  } finally {
    h.hooks.dispose();
  }
});

test('engine: the report of a Parallel of audits has every member\'s, also when they end at about the same time', async () => {
  const ws = workspace(['api'], `agents:
  perf: { extends: auditor, description: Performance only }
scenarios:
  audits:
    label: Audits
    agents:
      - parallel: [auditor, perf]
`);
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    const { taskId } = await h.engine.start({ text: 'Audit the api', scenario: 'audits' });
    const s = await runTask(h.engine, taskId);
    assert.equal(s.phase, 'done', JSON.stringify(s.checkpoint || h.engine.lastError(taskId)));
    const report = await h.engine.svc.readArtifact(taskId, 'report.md');
    assert.match(report, /\*\*auditor:\*\*/);
    assert.match(report, /\*\*perf:\*\*/);
  } finally {
    h.hooks.dispose();
  }
});

test('engine: the reviewers of a Parallel share the one diff collected for the round, and a later review collects it again', async () => {
  const ws = workspace(['api'], SCENARIO);
  const h = await harness(ws, { FAKE_REPOS: 'api' });
  try {
    const { taskId } = await h.engine.start({ text: 'Add the feature --repos api', scenario: 'ship' });
    const s = await runTask(h.engine, taskId);
    const config = await h.engine.config();
    const svc = h.engine.svc;
    const write = svc.writeArtifact.bind(svc);
    const written: string[] = [];
    svc.writeArtifact = async (id, rel, content) => (written.push(rel), write(id, rel, content));
    // Two members start at once.
    const [a, b] = await Promise.all([h.engine.reviewDiff(s, config), h.engine.reviewDiff(s, config)]);
    assert.deepEqual(a, b);
    assert.deepEqual(written, [`reviews/r${s.review.round}/diff.patch`], 'collected and written once');
    await h.engine.reviewDiff(s, config);
    assert.equal(written.length, 2, 'a review after them reads the repos as they are then');
  } finally {
    h.hooks.dispose();
  }
});
