// What a task does by itself when an agent is blocked: the agent settles it, the developers fix the tests' bugs, the
// sandbox opens for the task. The rules (machine), what you see of them (timeline, log) and what agents are told.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import { editableFrom, nextAction, replay, runOf } from '../src/machine';
import { describeEvent } from '../src/describe';
import { buildAgentPrompt } from '../src/prompt';
import { stepsOf } from '../src/view';
import { harness, only, runTask, text, waitFor, workspace } from './helpers/e2e';
import type { OrchEvent, StoredPipeline, TaskState, TestBug } from '../src/types';

const at = '2026-01-01T00:00:00.000Z';
const log = (events: object[]): OrchEvent[] => events.map((e, i) => ({ at, seq: i + 1, ...e }) as OrchEvent);
const PIPELINE = {
  mode: 'list',
  stages: [
    { agent: 'planner', output: 'plan', scope: 'task', approval: false },
    { agent: 'developer', output: 'code', scope: 'repo' },
    { agent: 'tester', output: 'tests', scope: 'repos' },
    { agent: 'reviewer', output: 'verdict', scope: 'task' },
  ],
  reviewLoop: { restartAt: 1, end: 3 },
} as unknown as StoredPipeline;
const start = (pipeline: StoredPipeline = PIPELINE): object[] => [
  { type: 'task_created', taskId: 'T-1', input: 'x', source: { kind: 'text', text: 'x' }, auto: true, pipeline, limits: { reviewRounds: 3, gateAttempts: 3 }, knownRepos: ['api', 'web'] },
  { type: 'intake_completed', spec: { id: 'T-1', source: { kind: 'text', text: 'x' }, title: 'x', description: 'x', acceptanceCriteria: [], links: [] } },
  { type: 'stage_started', agent: 'planner' },
  { type: 'stage_completed', agent: 'planner', artifact: 'plan/planner.md', plan: { type: 'feat', slug: 'x', repos: [{ name: 'api', mode: 'full' }, { name: 'web', mode: 'full' }], openQuestions: [] } },
];
const ran = (agent: string, repo?: string, more: object = {}): object[] => [{ type: 'stage_started', agent, ...(repo && { repo }) }, { type: 'stage_completed', agent, ...(repo && { repo }), artifact: `${agent}.md`, gates: 'pass', ...more }];
const BUG: TestBug = { repo: 'web', file: 'src/a.ts', problem: 'the total is negative' };
const found = (bugs: TestBug[] = [BUG]): object[] => [{ type: 'stage_started', agent: 'tester' }, { type: 'stage_failed', agent: 'tester', error: 'tester reports it cannot go on', blocked: true, bugs }];
const worked = [...start(), ...ran('developer', 'api'), ...ran('developer', 'web')];
const state = (events: object[]): TaskState => replay(log(events));

test('machine: bugs handed back twice in a review round are yours the third time, and a new round counts anew', () => {
  const round = [...found(), ...ran('developer', 'web')];
  const spent = [...worked, ...round, ...round];
  assert.equal(state(spent).bugRounds, 2);
  assert.equal(state([...spent, ...found()]).checkpoint!.id, 'agent-failure');
  const changes = ran('reviewer', undefined, { verdict: { status: 'changes_requested', summary: '', findings: [{ severity: 'blocker', repo: 'web', problem: 'p' }] } });
  const next = state([...spent, ...ran('tester'), ...changes, ...ran('developer', 'web'), ...found()]);
  assert.equal(next.review.round, 2);
  assert.deepEqual([next.checkpoint, next.next!.agent, next.nextMode, next.bugRounds], [null, 'developer', 'bugs', 1]);
  assert.equal(state([...spent, ...ran('tester'), ...changes, ...ran('developer', 'web'), ...round, ...ran('tester')]).next!.agent, 'reviewer', 'and the fix round goes on after it');
});

test('machine: a developer across all repos gets the bugs as one step; without a code stage before the tests they are yours', () => {
  const stages = PIPELINE.stages.map((s) => (s.agent === 'developer' ? { ...s, scope: 'repos' as const } : s));
  const wide = [...start({ ...PIPELINE, stages }), ...ran('developer')];
  const s = state([...wide, ...found()]);
  assert.deepEqual(s.next, { stage: 1, agent: 'developer' });
  assert.equal(state([...wide, ...found(), ...ran('developer')]).next!.agent, 'tester');
  const none = { ...PIPELINE, stages: PIPELINE.stages.filter((x) => x.agent !== 'developer'), reviewLoop: null };
  assert.equal(state([...start(none), ...found()]).checkpoint!.id, 'agent-failure');
});

test('machine: a developer that fails on a bug, and is retried, still goes back to the tester with it', () => {
  const s = state([...worked, ...found(), { type: 'stage_started', agent: 'developer', repo: 'web' }, { type: 'stage_failed', agent: 'developer', repo: 'web', error: 'boom' }, { type: 'checkpoint_answered', id: 'agent-failure', option: 'retry' }]);
  assert.deepEqual([s.next!.agent, s.nextMode, s.bugFix!.bugs], ['developer', 'retry', [BUG]]);
  const back = state([...worked, ...found(), { type: 'stage_started', agent: 'developer', repo: 'web' }, { type: 'stage_failed', agent: 'developer', repo: 'web', error: 'boom' }, { type: 'checkpoint_answered', id: 'agent-failure', option: 'retry' }, ...ran('developer', 'web')]);
  assert.deepEqual([back.next!.agent, back.nextMode], ['tester', 'retest']);
});

test('machine: while bugs are fixed the tests stage cannot be edited away, and the timeline shows only the steps still to run', () => {
  const events = [...worked, ...found()];
  const s = state(events);
  assert.equal(editableFrom(s), 3, 'only what follows the tester');
  const ahead = stepsOf(log(events), s, { running: false }).filter((x) => x.kind === 'agent' && !x.key).map((x) => `${x.agent}${x.repo ? `@${x.repo}` : ''}:${x.status}`);
  assert.deepEqual(ahead, ['developer@web:next', 'tester:pending', 'reviewer:pending']);
  const back = [...events, ...ran('developer', 'web')];
  assert.deepEqual(stepsOf(log(back), state(back), { running: false }).filter((x) => x.kind === 'agent' && !x.key).map((x) => `${x.agent}:${x.status}`), ['tester:next', 'reviewer:pending']);
});

test('machine: a step the sandbox was opened for runs again without asking, and what was opened adds up', () => {
  const dev = { agent: 'developer', repo: 'api' };
  const open = (w: object): object[] => [{ type: 'stage_started', ...dev }, { type: 'sandbox_widened', ...dev, network: [], writable: [], localPorts: false, ...w }, { type: 'stage_failed', ...dev, error: 'refused', blocked: true, again: true }];
  const s = state([...start(), ...open({ network: ['a.dev'] }), ...open({ network: ['a.dev', 'b.dev'], localPorts: true }), ...open({ writable: ['~/.cache/x'] })]);
  assert.deepEqual([s.checkpoint, s.next, s.nextMode], [null, { stage: 1, ...dev }, 'retry']);
  assert.deepEqual(s.widened, { network: ['a.dev', 'b.dev'], writable: ['~/.cache/x'], localPorts: true });
});

test("log: what a task did about a block by itself is said as that, not as a failure", () => {
  const said = (e: object): string => describeEvent(log([e])[0]!)!.text;
  assert.match(said(found()[1]!), /tester found bugs, handed to the developers: the total is negative/);
  assert.match(said({ type: 'stage_failed', agent: 'developer', repo: 'api', error: 'x', blocked: true, again: true }), /developer @ api runs again with the sandbox widened/);
  assert.match(said({ type: 'sandbox_widened', agent: 'developer', repo: 'api', network: ['a.dev'], writable: ['~/.cache/x'], localPorts: true }), /hosts a\.dev; folders ~\/\.cache\/x; local ports/);
  assert.match(said(ran('developer', 'api', { forUser: ['open the page'] })[1]!), /left to you: open the page/);
});

const promptOf = (s: TaskState, opts: { sandboxed?: boolean; autoWiden?: boolean } = {}): string => {
  const next = nextAction(s);
  assert.ok(next.kind === 'run');
  return buildAgentPrompt({ state: s, next, taskDir: '/t', language: 'English', ...opts });
};

test('prompt: each developer gets the bugs of its repo, the tester all of them, and nobody else any', () => {
  const both = [...worked, ...found([BUG, { repo: 'api', problem: 'no index' }])];
  const api = promptOf(state(both));
  assert.match(api, /Mode: bugs[\s\S]*- api: no index/);
  assert.doesNotMatch(api, /total is negative/);
  assert.match(promptOf(state([...both, ...ran('developer', 'api')])), /- web\/src\/a\.ts: the total is negative/);
  const back = promptOf(state([...both, ...ran('developer', 'api'), ...ran('developer', 'web')]));
  assert.match(back, /Mode: retest[\s\S]*total is negative[\s\S]*no index/);
  assert.doesNotMatch(promptOf(state([...both, ...ran('developer', 'api'), ...ran('developer', 'web'), ...ran('tester')])), /Bugs the tests show/);
});

test('prompt: only a tests stage is told how to hand bugs over, and only with autoWiden an agent how to ask for the sandbox', () => {
  const dev = state(start());
  const tester = state(worked);
  assert.match(promptOf(tester), /report blocked with "bugs"/);
  assert.doesNotMatch(promptOf(dev), /report blocked with "bugs"/);
  assert.match(promptOf(dev), /is no blocker: check what you can another way/);
  assert.doesNotMatch(promptOf(dev, { sandboxed: true, autoWiden: false }), /"needs"/);
  assert.doesNotMatch(promptOf(dev, { sandboxed: false, autoWiden: true }), /"needs"/);
  assert.match(promptOf(dev, { sandboxed: true, autoWiden: true }), /"needs": \{"network"/);
  assert.match(promptOf({ ...dev, widened: { network: ['a.dev'], writable: [], localPorts: false } }, { sandboxed: true, autoWiden: true }), /Opened for this task: hosts a\.dev\./);
});

test('prompt: a step run again is told what it left to you, and a reviewer that an unrun check is no blocker', () => {
  const left = [...start(), ...ran('developer', 'api', { forUser: ['open the page'] })];
  assert.doesNotMatch(promptOf(state(left)), /open the page/, "another repo's developer has its own");
  const s = state(left);
  assert.match(buildAgentPrompt({ state: s, next: runOf(s, { stage: 1, agent: 'developer', repo: 'api' }), taskDir: '/t', language: 'English' }), /left to the user when it last ran[^\n]*\n- open the page/);
  const review = promptOf(state([...left, ...ran('developer', 'web'), ...ran('tester')]));
  assert.match(review, /that it was not run is a minor finding at most/);
  assert.match(review, /- developer @ api: open the page/);
});

test('engine: a tester that settles what blocked it has its checks run again; what fails while it does is said', async () => {
  const ws = (): string => workspace(['api'], 'pipeline: [planner, developer, tester]\nrepos:\n  api:\n    gates:\n      - { name: test, cmd: "true" }\n');
  const run = async (env: Record<string, string>) => {
    const h = await harness(ws(), { FAKE_REPOS: 'api', ...env });
    try {
      const { taskId } = await h.engine.start({ text: 'Add the feature', auto: true });
      return { s: await runTask(h.engine, taskId), events: await h.engine.svc.events(taskId) };
    } finally {
      h.hooks.dispose();
    }
  };
  const settled = await run({ FAKE_SETTLES: 'tester' });
  const broken = await run({ FAKE_SETTLES: 'developer', FAKE_ON_SETTLE: 'error' });
  assert.equal(settled.s.checkpoint!.id, 'confirm-push', JSON.stringify(settled.s.checkpoint));
  assert.equal(only(settled.events, 'gates_ran').filter((e) => e.agent === 'tester').length, 2, 'what it changed meanwhile is checked');
  assert.equal(settled.s.forUser![0]!.agent, 'tester');
  assert.equal(broken.s.checkpoint!.id, 'agent-failure');
  assert.match(broken.s.checkpoint!.reason!, /the model is gone/);
});

test('engine: Stop while an agent settles what blocks it stops the task, and records no failure', async () => {
  const h = await harness(workspace(['api'], 'pipeline: [planner, developer]\nrepos:\n  api: {}\n'), { FAKE_REPOS: 'api', FAKE_SETTLES: 'developer', FAKE_ON_SETTLE: 'hang' });
  try {
    const { taskId } = await h.engine.start({ text: 'Add the feature', auto: true });
    h.engine.launch(taskId);
    await waitFor(async () => only(await h.engine.svc.events(taskId), 'note').some((e) => /Asked to settle/.test(e.message)) || null, 30000);
    await h.engine.stop(taskId);
    const s = await waitFor(async () => (h.engine.isRunning(taskId) ? null : h.engine.svc.state(taskId)), 30000);
    assert.equal(s.status, 'stopped');
    assert.equal(only(await h.engine.svc.events(taskId), 'stage_failed').length, 0);
  } finally {
    h.hooks.dispose();
  }
});

test('engine: a host opened for a task reaches its checks and its commit hooks, not the ones before it', async () => {
  const h = await harness(workspace(['api'], 'pipeline: [planner, developer]\npolicy: { autoWiden: true }\nrepos:\n  api:\n    gates:\n      - { name: test, cmd: "true" }\n'), { FAKE_REPOS: 'api', FAKE_NEEDS: JSON.stringify({ network: ['cdn.playwright.dev'], writable: ['~/.cache/ms-playwright'] }) });
  try {
    const { taskId } = await h.engine.start({ text: 'Add the feature', auto: true });
    const s = await runTask(h.engine, taskId);
    assert.equal(s.checkpoint!.id, 'confirm-push', JSON.stringify(s.checkpoint));
    const opened = h.sandboxed.map((p) => p.network.includes('cdn.playwright.dev') && p.allowWrite.includes('~/.cache/ms-playwright'));
    assert.equal(opened[0], false, 'the probe before the first step');
    const git = (p: (typeof h.sandboxed)[number]): boolean => p.allowWrite.some((d) => d.endsWith('.git'));
    assert.ok(h.sandboxed.some((p, i) => opened[i] && !git(p)), 'the checks');
    assert.ok(h.sandboxed.filter(git).length > 0 && h.sandboxed.every((p, i) => !git(p) || opened[i]), 'the commit');
    const developers = (await h.engine.svc.events(taskId)).filter((e) => e.type === 'stage_started' && e.agent === 'developer');
    const prompt = text((await h.engine.svc.readTranscript({ taskId, key: `${String(developers[1]!.seq).padStart(4, '0')}-developer-api` })).find((i) => i.type === 'prompt')!.text);
    assert.match(prompt, /Opened for this task: hosts cdn\.playwright\.dev; folders ~\/\.cache\/ms-playwright/);
  } finally {
    h.hooks.dispose();
  }
});
