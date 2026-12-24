// The agents on the task screen (page/task.ts): one with its whole transcript, a few side by side, many as a list, and
// what a review found beside the agent that fixes it; and the box that talks to them.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { sent, taskScreen } from './helpers/task-page';

const stage = (agent: string, output: string) => ({ agent, output, scope: output === 'code' ? 'repo' : 'task' });
const PIPELINE = { mode: 'full', stages: [stage('planner', 'plan'), stage('developer', 'code'), stage('reviewer', 'verdict')], reviewLoop: { restartAt: 1, end: 2, maxRounds: 3 } };
const WORDS = { plural: (n: number, w: string) => `${n} ${n === 1 ? w : `${w}s`}`, money: (n: number) => `$${n}`, fmtTokens: (n: number) => `${n / 1000}k` };
const run = (agent: string, status: string, more: object = {}) => ({ kind: 'agent', agent, status, round: 1, ...more });
const plan = run('planner', 'done', { key: 'p' });
const RUNNING = { status: { key: 'running', tone: 'accent', label: 'Working', group: 'running', resumable: false }, pipeline: PIPELINE, maxRounds: 3 };
const screen = (steps: object[], more: object = {}) => taskScreen({ ...RUNNING, steps, live: { key: 'a', text: 'Editing pay.ts' }, ...more }, { shell: WORDS });
const cards = (html: string) => [...html.matchAll(/<section data-lane="([^"]*)">/g)].map((m) => m[1]);
const two = [plan, run('developer', 'running', { repo: 'api', key: 'a', files: 7 }), run('developer', 'running', { repo: 'web', key: 'b' })];

test('crew: agents at work at once stand side by side, each with what it has used', async () => {
  const usage = (ctxPct: number, tokens: number, costUsd: number) => ({ model: 'claude-sonnet-5-6', effort: 'medium', ctxPct, tokens, costUsd });
  const { regions, view } = await screen(two, { liveUsage: { a: usage(38, 61000, 0.31), b: usage(24, 39000, 0.22) } });
  assert.deepEqual(cards(regions.lanes!), ['a', 'b']);
  assert.match(regions.lanes!, /<b>api<\/b><span class="muted small">developer · Sonnet 5\.6 · medium<\/span>.*38%.*7 files.*61k tokens.*\$0\.31.*<b>web<\/b>.*24%.*39k tokens.*\$0\.22/s);
  assert.match(regions['task-head']!, /<h2>Two developers are writing code<\/h2>.*Read-only outside each lane’s repository/s);
  view.actions['lane-solo']!({ dataset: { key: 'b' } });
  assert.deepEqual(cards(regions.lanes!), ['b'], 'the whole width');
  view.actions['lane-solo']!({ dataset: { key: 'b' } });
  assert.deepEqual(cards(regions.lanes!), ['a', 'b']);
});

test('crew: a lane that has not started says what it waits for', async () => {
  const { regions } = await screen([plan, run('developer', 'running', { repo: 'api', key: 'a' }), run('developer', 'pending', { repo: 'web' })]);
  assert.deepEqual(cards(regions.lanes!), ['a', 'wait-developer-web']);
  assert.match(regions.lanes!, /Starts once api is done/);
  assert.match(regions['task-head']!, /<h2>The developer is writing code in api<\/h2>/);
});

test('crew: more repos than fit are a list, the one you pick beside it; Working leaves those at work', async () => {
  const names = ['api', 'web', 'search', 'mailer'];
  const { regions, view } = await screen([plan, ...names.map((repo, i) => run('developer', i < 2 ? 'running' : 'done', { repo, key: 'abcd'[i], ...(i === 3 && { gateRuns: [{ status: 'fail' }] }) }))]);
  const rows = () => [...regions['crew-list']!.matchAll(/repo-row [^>]*data-key="(\w)">.*?<b>(\w+)<\/b><span class="small repo-says">([^<]*)</gs)].map((m) => m.slice(1, 4).join(' '));
  assert.deepEqual(rows(), ['a api Editing pay.ts', 'b web Working', 'c search Done', 'd mailer Checks are red']);
  assert.match(regions['task-head']!, /<h2>4 repositories<\/h2>/);
  assert.deepEqual(cards(regions.lanes!), ['a']);
  view.actions['select-step']!({ dataset: { key: 'd' } });
  assert.deepEqual(cards(regions.lanes!), ['d']);
  view.actions['crew-working']!({ dataset: { id: 'working' } });
  assert.deepEqual(rows(), ['a api Editing pay.ts', 'b web Working']);
});

test('crew: a fix round lists what the review found and what became of each, beside the agent that fixes it', async () => {
  const finding = (problem: string, state: string, severity = 'major') => ({ problem, state, severity, file: 'src/pay.ts', line: 3, agents: ['reviewer'], fix: 'Take a <lock>' });
  const reviews = [{ round: 1, findings: [finding('Paid out twice', 'fixed'), finding('Rounded early', 'fixing'), finding('Anyone reads it', 'next'), finding('A wrong name', 'left', 'minor')] }];
  const steps = [plan, run('developer', 'done', { repo: 'api', key: 'd1' }), run('reviewer', 'done', { key: 'r1', verdict: { status: 'changes_requested', findings: 4, blocking: 3 } }), run('developer', 'running', { repo: 'api', round: 2, key: 'a' }), run('reviewer', 'pending', { round: 2 })];
  const { regions } = await screen(steps, { round: 2, reviews });
  assert.match(regions['task-head']!, /<h2>Fixing what round 1 found<\/h2>/);
  assert.deepEqual([...regions['crew-list']!.matchAll(/<b>([^<]*)<\/b>.*?class="found-state">([^<]*)</gs)].map((m) => `${m[1]}: ${m[2]}`), ['Paid out twice: Fixed', 'Rounded early: Fixing now', 'Anyone reads it: Next', 'A wrong name: Minor, left as it is']);
  assert.match(regions['crew-list']!, /src\/pay\.ts:3<.*Take a &lt;lock&gt;.*If round 3 still ends with a blocker, you decide what to do next\./s);
  assert.deepEqual(cards(regions.lanes!), ['a']);
  assert.match(regions['task-way']!, /fixing 2</, "the card says how many are its agent's");
});

test('crew: the round of a review is yours to pick; without a pick, the last that found something', async () => {
  const finding = (problem: string) => ({ problem, state: 'fixed', severity: 'major', file: 'a.ts', line: 1, agents: ['reviewer'], fix: '' });
  const reviews = [{ round: 1, findings: [finding('First')] }, { round: 2, findings: [finding('Second')] }, { round: 3, findings: [] }];
  const steps = [plan, run('developer', 'done', { repo: 'api', key: 'd1' }), run('reviewer', 'done', { key: 'r1', verdict: { status: 'changes_requested', findings: 1, blocking: 1 } }), run('developer', 'running', { repo: 'api', round: 2, key: 'a' }), run('reviewer', 'pending', { round: 2 })];
  const page = await screen(steps, { round: 2, reviews });
  const found = () => [...page.regions['crew-list']!.matchAll(/class="found [\s\S]*?<b>([^<]*)</g)].map((m) => m[1]);
  assert.deepEqual([...page.regions['crew-list']!.matchAll(/data-action="crew-round" data-id="(\d)" aria-pressed="(\w+)"/g)].map((m) => m.slice(1)), [['1', 'false'], ['2', 'true']], 'a round that found nothing is not offered');
  assert.deepEqual(found(), ['Second']);
  page.view.actions['crew-round']!({ dataset: { id: '1' } });
  assert.deepEqual(found(), ['First']);
});

test('crew: a message goes to every agent at work, or to the one you pick; none at work, no box', async () => {
  const text = { value: ' use the lock ' };
  const page = await taskScreen({ ...RUNNING, steps: two, live: { key: 'a', text: '' }, messageTo: ['a', 'b'] }, { shell: { ...WORDS, $: (sel: string) => (sel === '#msg-text' ? text : sel === '#view' ? {} : null) } });
  assert.match(page.regions['message-box']!, /placeholder="Tell both agents something, or pick one".*<option value="">Both<\/option><option value="a" >api<\/option><option value="b" >web<\/option>/s);
  await page.view.actions['send-message']!({});
  page.view.changes['msg-to']!({ value: 'b' });
  assert.match(page.regions['message-box']!, /placeholder="Tell the developer in web something"/);
  text.value = 'you too';
  page.view.inputs.msg!(text);
  page.view.render();
  assert.match(page.regions['message-box']!, /<textarea[^>]*>you too<\/textarea>/, 'what you type is there when the screen is drawn again');
  await page.view.actions['send-message']!({});
  assert.deepEqual(sent(page.calls), [['message', { taskId: 'T-1', text: 'use the lock' }], ['message', { taskId: 'T-1', text: 'you too', key: 'b' }]]);
  assert.equal((await screen(two)).regions['message-box'], '');
});

test('task screen: what the task asks is the tab it opens on; another tab keeps a mark that it waits', async () => {
  const { regions, view } = await screen(two, { status: { key: 'waiting', tone: 'you', label: 'Red', group: 'attention', resumable: false }, live: null, checkpointFull: { id: 'gate-failure', options: ['retry', 'stop'], at: 'now' }, checkpointContext: { format: 'log', text: 'x' } });
  assert.match(regions['task-head']!, /class="tab active" data-action="tab" data-tab="now">Checks</);
  view.actions.tab!({ dataset: { tab: 'files' } });
  assert.match(regions['task-head']!, /data-tab="now"><span class="tab-asks"[^>]*><\/span>Checks<.*class="tab active" data-action="tab" data-tab="files"/s);
});
