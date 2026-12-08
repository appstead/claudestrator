// A Loop's rule (LoopRule): when the review lets the task past it (`until`), and what a fix round fixes (`fix`). Read
// from config.yaml, carried into the pipeline, decided by the machine, said to the fixers.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import * as config from '../src/config';
import { buildPipeline } from '../src/pipeline';
import { replay } from '../src/machine';
import { buildAgentPrompt } from '../src/prompt';
import { parseStageReport } from '../src/prompt';
import { flattenSteps, nestSteps } from '../src/steps';
import { validateConfigLayer } from '../src/protocol';
import { findingsToFix, mergedFindings, overLimits } from '../src/review-rules';
import type { ConfigLayer, Layer } from '../src/config';
import type { EventBody, Finding, OrchEvent, PlanMeta, ReviewLoop, Spec, StoredPipeline, TaskState } from '../src/types';

const at = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();
const timed = (events: EventBody[]): OrchEvent[] => events.map((e, i) => ({ ...e, at: at(i) }) as OrchEvent);
const layer = (c: ConfigLayer): Layer => ({ name: 'project', baseDir: '/ws/.claudestrator', config: c });
const spec: Spec = { id: 'T-1', source: { kind: 'text', text: 'x' }, title: 'x', description: 'x', acceptanceCriteria: [], links: [] };
const PLAN: PlanMeta = { type: 'feat', slug: 'max-bet', title: 'add max bet', repos: [{ name: 'api', mode: 'full' }], openQuestions: [] };

function passed<T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> {
  assert.ok(r.ok, JSON.stringify(r));
  return r as Extract<T, { ok: true }>;
}

const f = (severity: Finding['severity'], file?: string, line?: number): Finding => ({ severity, repo: 'api', ...(file && { file }), ...(line && { line }), problem: `${severity} at ${file}:${line}` });

test('loop rule: two reviewers on the same line make one finding of the higher severity; one without a line is its own', () => {
  const merged = mergedFindings([{ findings: [f('minor', 'a.ts', 3), f('major'), f('minor', 'a.ts', 4)] }, { findings: [f('blocker', 'a.ts', 3), f('major')] }]);
  assert.deepEqual(merged.map((x) => [x.severity, x.file, x.line]), [['blocker', 'a.ts', 3], ['major', undefined, undefined], ['minor', 'a.ts', 4], ['major', undefined, undefined]]);
});

test('loop rule: without limits of its own a Loop allows no blocker or major and fixes those; with them, what it says', () => {
  const two = [f('major', 'a.ts', 1), f('major', 'b.ts', 1), f('minor', 'c.ts', 1)];
  assert.deepEqual(overLimits(two, null), ['major']);
  assert.deepEqual(overLimits(two, { until: { blocker: 0, major: 2 } }), []);
  assert.deepEqual(overLimits([...two, f('major', 'd.ts', 1)], { until: { blocker: 0, major: 2 } }), ['major']);
  assert.deepEqual(overLimits(two, { until: { minor: 0 } }), ['minor'], 'a severity it does not name is not counted');
  assert.deepEqual(findingsToFix(two, null).map((x) => x.file), ['a.ts', 'b.ts']);
  assert.deepEqual(findingsToFix(two, { fix: ['minor'] }).map((x) => x.file), ['c.ts']);
});

test("loop rule: config.yaml writes it on the Loop, it is checked, and it reaches the pipeline's review loop", () => {
  const steps = [{ loop: { rounds: 3, until: { blocker: 0, major: 2 }, fix: ['blocker' as const, 'major' as const], steps: ['developer', 'reviewer'] } }];
  assert.deepEqual(nestSteps(flattenSteps(steps)), steps, 'read and written again as it was');
  assert.deepEqual(validateConfigLayer({ scenarios: { quick: { agents: steps } } }), []);
  assert.notDeepEqual(validateConfigLayer({ scenarios: { quick: { agents: [{ loop: { until: { major: -1 }, steps: ['developer', 'reviewer'] } }] } } }), []);
  assert.notDeepEqual(validateConfigLayer({ scenarios: { quick: { agents: [{ loop: { fix: [], steps: ['developer', 'reviewer'] } }] } } }), []);
  assert.notDeepEqual(validateConfigLayer({ scenarios: { quick: { agents: [{ loop: { fix: ['critical'], steps: ['developer', 'reviewer'] } }] } } }), []);

  const c = passed(config.resolveConfig([config.builtinLayer(), layer({ scenarios: { quick: { label: 'Quick', agents: [{ loop: { rounds: 3, until: { blocker: 0, major: 2 }, fix: ['blocker'], steps: ['developer', 'reviewer'] } }] } } })])).config;
  const loop = buildPipeline(c, { scenario: 'quick' }).reviewLoop!;
  assert.deepEqual([loop.maxRounds, loop.until, loop.fix, loop.explicit], [3, { blocker: 0, major: 2 }, ['blocker'], true]);
});

/** The built-in pipeline with this rule on its review loop: a one-repo task whose reviewer reports `rounds[i]` in round i + 1. */
function reviewed(rule: Pick<ReviewLoop, 'until' | 'fix'>, rounds: Finding[][], reviewRounds = 3): TaskState {
  const r = passed(config.resolveConfig([config.builtinLayer()]));
  const built = buildPipeline(r.config);
  const pipeline: StoredPipeline = { ...built, reviewLoop: { ...built.reviewLoop!, ...rule } };
  const events: EventBody[] = [
    { type: 'task_created', taskId: 'T-1', input: 'x', source: { kind: 'text', text: 'x' }, auto: false, pipeline, limits: { reviewRounds, gateAttempts: 3 }, knownRepos: [] },
    { type: 'intake_completed', spec },
    { type: 'stage_started', agent: 'planner' },
    { type: 'stage_completed', agent: 'planner', artifact: 'p', plan: PLAN },
    { type: 'checkpoint_answered', id: 'approve-plan', option: 'approve' },
  ];
  rounds.forEach((findings, i) => {
    const n = i + 1;
    const status = findings.some((x) => x.severity !== 'minor') ? 'changes_requested' : 'approved';
    events.push(
      { type: 'stage_started', agent: 'developer', repo: 'api' },
      { type: 'stage_completed', agent: 'developer', repo: 'api', artifact: `reports/r${n}/developer-api.md`, gates: 'pass' },
      { type: 'stage_started', agent: 'tester' },
      { type: 'stage_completed', agent: 'tester', artifact: `reports/r${n}/tester.md`, gates: 'pass' },
      { type: 'stage_started', agent: 'reviewer' },
      { type: 'stage_completed', agent: 'reviewer', artifact: `reviews/r${n}/reviewer.md`, verdict: { status, summary: 'x', findings } },
    );
  });
  return replay(timed(events));
}

test('loop rule: findings within its limits let the task past the Loop, and go to the PR as findings left', () => {
  const s = reviewed({ until: { blocker: 0, major: 2 } }, [[f('major', 'a.ts', 1), f('major', 'b.ts', 1)]]);
  assert.equal(s.checkpoint, null);
  assert.equal(s.review.fixing, false);
  assert.equal(s.review.round, 1);
  assert.deepEqual(s.review.openFindings.map((x) => x.file), ['a.ts', 'b.ts']);
});

test('loop rule: over its limits a fix round fixes only the severities it names, and the fixer is told which', () => {
  const s = reviewed({ until: { blocker: 0, major: 0, minor: 0 }, fix: ['minor'] }, [[f('minor', 'a.ts', 1), f('major', 'b.ts', 2)]]);
  assert.equal(s.checkpoint, null);
  assert.equal(s.review.fixing, true);
  assert.equal(s.review.round, 2);
  assert.ok(s.next);
  const prompt = buildAgentPrompt({ state: s, next: { kind: 'run', step: s.next!, mode: 'fix', round: 2, inputs: [], output: 'code' } as never, taskDir: '/t', language: 'English' });
  assert.match(prompt, /Fix the minor findings; leave the others\./);
});

test('loop rule: over its limits with nothing it fixes, the task asks you; past its rounds, it says what is over', () => {
  const none = reviewed({ until: { blocker: 0, major: 0 }, fix: ['blocker'] }, [[f('major', 'b.ts', 2)]]);
  assert.equal(none.checkpoint!.id, 'review-limit');
  assert.match(none.checkpoint!.reason!, /more major findings than the Loop allows, and its fix rounds fix only blocker findings/);

  const spent = reviewed({ until: { blocker: 0, major: 1 } }, [[f('major', 'a.ts', 1), f('major', 'b.ts', 1)], [f('major', 'a.ts', 1), f('major', 'b.ts', 1)]], 2);
  assert.equal(spent.checkpoint!.id, 'review-limit');
  assert.match(spent.checkpoint!.reason!, /round 2 of 2 still has more major findings than the Loop allows/);
});

test('loop rule: a verdict without a status gets the one its findings mean; one that contradicts them is refused', () => {
  const json = (v: unknown) => `Report.\n\n\`\`\`json\n${JSON.stringify(v)}\n\`\`\``;
  const ok = parseStageReport({ output: 'verdict', text: json({ summary: 's', findings: [{ severity: 'major', problem: 'p' }] }) });
  assert.ok(ok.ok && ok.verdict && ok.verdict.status === 'changes_requested', JSON.stringify(ok));
  const clean = parseStageReport({ output: 'verdict', text: json({ summary: 's', findings: [{ severity: 'minor', problem: 'p' }] }) });
  assert.ok(clean.ok && clean.verdict && clean.verdict.status === 'approved', JSON.stringify(clean));
  const wrong = parseStageReport({ output: 'verdict', text: json({ status: 'approved', summary: 's', findings: [{ severity: 'blocker', problem: 'p' }] }) });
  assert.equal(wrong.ok, false);
});
