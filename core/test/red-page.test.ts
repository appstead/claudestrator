// Red checks, as their question shows them: every try with its output, the agent's last words, and what to do about it.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { gateTries } from '../src/gates';
import { sent, taskScreen } from './helpers/task-page';

const summary = (n: number) => `PASS api lint\nFAIL api unit tests (exit 1; cd api/. && npm test -- --run) log: /t/api.unit-tests.log\n    PASS a.test.ts\n    FAIL b.test.ts <${n}>\n    \n    Tests: ${n} failed`;
const tries = gateTries([{ attempt: 1, summary: summary(3) }, { attempt: 2, summary: summary(2) }, { attempt: 2, summary: summary(1) }]);

test('gates: each try keeps what passed and what stayed red with its output; one run again counts once', () => {
  assert.deepEqual(tries.map((t) => t.attempt), [1, 2]);
  assert.deepEqual(tries[1], { attempt: 2, passed: ['lint'], red: [{ repo: 'api', name: 'unit tests', output: 'PASS a.test.ts\nFAIL b.test.ts <1>\n\nTests: 1 failed', cmd: 'npm test -- --run', log: '/t/api.unit-tests.log' }] });
  assert.deepEqual(gateTries([{ attempt: 1, summary: 'FAIL api services: db did not start\nSKIP web: no changes' }])[0]!.red, [{ repo: 'api', name: 'services', output: 'db did not start' }]);
});

const defaults = { byModel: {}, models: [] };
const red = (more: Record<string, unknown> = {}) => ({
  checkpointFull: { id: 'gate-failure', options: ['retry', 'continue', 'stop'], at: 'now', step: { agent: 'developer', repo: 'api', stage: 1 } },
  checkpointContext: { format: 'log', text: summary(1), tries, maxTries: 3, says: 'The merge drops the email.' },
  steps: [{ kind: 'agent', agent: 'developer', repo: 'api', status: 'done', key: 'k', model: 'claude-sonnet-5-6', gateRuns: [{ attempt: 2, status: 'fail' }] }],
  fix: 'checkpoint',
  ...more,
});
const el = (dataset: Record<string, string>) => ({ dataset, classList: { add() {}, remove() {} } });

test('red page: the last try is open, the ones before are a click away, the agent says why under them', async () => {
  const { regions, view } = await taskScreen(red());
  const body = () => regions['task-checkpoint']!;
  assert.match(regions['task-head']!, /<h2>unit tests still red in api after 2 tries<\/h2>/);
  assert.match(body(), /lint passed\. The work so far is kept\./);
  assert.match(body(), /<b>unit tests<\/b><span class="muted">try 2 of 3<\/span>[\s\S]*data-path="\/t\/api\.unit-tests\.log"/);
  assert.match(body(), /<b>\$ npm test -- --run<\/b>\n<span class="ok">PASS a\.test\.ts<\/span>\n<span class="err">FAIL b\.test\.ts &lt;1&gt;<\/span>/);
  assert.match(body(), /developer in api<\/p><div class="markdown"><p>The merge drops the email\./);
  view.actions['red-try']!(el({ i: '1' }));
  assert.match(body(), /try 1 of 3[\s\S]*&lt;3&gt;/);
  assert.doesNotMatch(body(), /Open the log/, 'the log on disk is the last try\'s');
});

test('red page: another try takes your words; a stronger model takes over; past it, the PR says so', async () => {
  const models = [['inherit', 'Default'], ['haiku', 'Haiku'], ['fable', 'Fable 5.2'], ['opus', 'Opus 5.6'], ['sonnet', 'Sonnet']];
  const box = { value: 'Keep the account email', focus() {} };
  const shell = { modelChoices: () => models, $: (sel: string) => (sel === '#cp-feedback' ? box : sel === '#view' ? { innerHTML: '' } : null) };
  const { regions, view, calls } = await taskScreen(red(), { shell, overview: { defaults } });
  assert.match(regions['task-form']!, /data-option="retry" data-model="opus">[\s\S]*Opus 5\.6 works as developer from here on/, 'the next one up, not the strongest there is');
  assert.match(regions['task-form']!, /data-option="continue">[\s\S]*The pull request will say it was red/);
  await view.actions.answer!(el({ option: 'retry' }));
  await view.actions.answer!(el({ option: 'retry', model: 'opus' }));
  assert.deepEqual(sent(calls), [
    ['answer', { taskId: 'T-1', checkpointId: 'gate-failure', option: 'retry', feedback: 'Keep the account email', at: 'now' }],
    ['answer', { taskId: 'T-1', checkpointId: 'gate-failure', option: 'retry', feedback: 'Keep the account email', at: 'now', model: 'opus' }],
  ]);
  const top = await taskScreen(red({ model: { developer: 'fable' } }), { shell, overview: { defaults } });
  assert.doesNotMatch(top.regions['task-form']!, /data-model/, 'nothing is stronger');
});
