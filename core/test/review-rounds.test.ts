// What a task's screen lists of its review rounds: each finding once, whose it is, and what became of it.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { reviewRounds } from '../src/review-rounds';
import type { Finding, OrchEvent, TaskState } from '../src/types';
import type { StepItem } from '../src/wire';

const stage = (agent: string, output: string) => ({ agent, output, scope: output === 'code' ? 'repo' : 'task' });
const state = (round: number): TaskState =>
  ({
    review: { round },
    pipeline: { stages: [stage('developer', 'code'), stage('reviewer', 'verdict'), stage('security', 'verdict')], reviewLoop: { restartAt: 0, end: 2, maxRounds: 3 } },
  }) as unknown as TaskState;

const twice: Finding = { severity: 'blocker', repo: 'api', file: 'src/pay.ts', line: 63, problem: 'A refund can be paid out twice' };
const rounded: Finding = { severity: 'major', repo: 'web', file: 'src/amount.ts', line: 28, problem: 'Rounded before the tax' };
const name: Finding = { severity: 'minor', repo: 'api', file: 'src/amount.ts', line: 12, problem: 'The name says cents' };
const settings: Finding = { severity: 'major', repo: 'api', file: '.claude/settings.json', line: 1, problem: 'A hook is missing', yours: true };

const verdict = (agent: string, round: number, findings: Finding[]) => ({
  event: { type: 'stage_completed', artifact: `${agent}-${round}.md`, verdict: { status: findings.length ? 'changes_requested' : 'approved', summary: '', findings } } as unknown as OrchEvent,
  step: { kind: 'agent', agent, round, status: 'done', artifact: `${agent}-${round}.md`, verdict: { status: 'approved', findings: findings.length, blocking: 0 } } as unknown as StepItem,
});
const dev = (repo: string, status: string, round = 2) => ({ kind: 'agent', agent: 'developer', repo, status, round }) as StepItem;
const first = [verdict('reviewer', 1, [twice, name, settings]), verdict('security', 1, [{ ...twice, severity: 'major' }, rounded])];

const rounds = (round: number, verdicts: ReturnType<typeof verdict>[], more: StepItem[] = []) =>
  reviewRounds({ events: verdicts.map((v) => v.event), state: state(round), steps: [...verdicts.map((v) => v.step), ...more] });
const fates = (round: ReturnType<typeof reviewRounds>[number]) => round.findings.map((f) => [f.problem, f.state]);

test('review rounds: the reviewers of a round make one list, a place two of them found once', () => {
  const [only, ...rest] = rounds(1, first);
  assert.equal(rest.length, 0);
  assert.deepEqual(only!.findings.map((f) => [f.problem, f.severity, f.agents]), [
    [twice.problem, 'blocker', ['reviewer', 'security']],
    [name.problem, 'minor', ['reviewer']],
    [settings.problem, 'major', ['reviewer']],
    [rounded.problem, 'major', ['security']],
  ]);
  assert.deepEqual(fates(only!), [[twice.problem, 'open'], [name.problem, 'left'], [settings.problem, 'yours'], [rounded.problem, 'open']]);
});

test("review rounds: while the next round runs, a finding is as far as its repo's developer is", () => {
  const under = (...more: StepItem[]) => new Map(fates(rounds(2, first, more)[0]!) as [string, string][]);
  const now = under(dev('api', 'running'), dev('web', 'pending'));
  assert.equal(now.get(twice.problem), 'fixing');
  assert.equal(now.get(rounded.problem), 'next', 'its developer has not started');
  assert.equal(now.get(name.problem), 'left', 'no round fixes it');
  const reviewed = under(dev('api', 'done'), dev('web', 'done'), { kind: 'agent', agent: 'reviewer', round: 2, status: 'running' } as StepItem);
  assert.equal(reviewed.get(twice.problem), 'made', 'to be read by the review');
});

test('review rounds: the review after a fix says whether it worked, once all of its reviewers reported', () => {
  const fixed = [dev('api', 'done'), dev('web', 'done')];
  const half = rounds(2, [...first, verdict('reviewer', 2, [twice])], [...fixed, { kind: 'agent', agent: 'security', round: 2, status: 'running' } as StepItem]);
  assert.deepEqual(fates(half[0]!)[0], [twice.problem, 'made'], 'security may still say more');
  const [one, two] = rounds(2, [...first, verdict('reviewer', 2, [twice]), verdict('security', 2, [])], fixed);
  assert.deepEqual(fates(one!), [[twice.problem, 'again'], [name.problem, 'left'], [settings.problem, 'yours'], [rounded.problem, 'fixed']]);
  assert.deepEqual([two!.round, fates(two!)], [2, [[twice.problem, 'open']]]);
});

test('review rounds: a task whose reviewers have not reported has none', () => {
  assert.deepEqual(rounds(1, [], [dev('api', 'running', 1)]), []);
});
