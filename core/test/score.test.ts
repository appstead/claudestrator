// A task's way as columns (page/score.ts), run here as the page runs it, and the cards the task screen draws of it.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import { taskScreen } from './helpers/task-page';

interface Step { kind: string; status: string; agent?: string; repo?: string; round?: number; id?: string; key?: string; label?: string; perRepo?: boolean; startedAt?: string; endedAt?: string; costUsd?: number }
interface Col { head: string; nodes: { step: Step; past: Step[] }[]; loop: boolean }
interface Score { before: Col[]; cols: Col[]; ahead: Col[]; round: number }

const page: { scoreOf?: (args: unknown) => Score } = {};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'page', 'score.js'), 'utf8'), { window: page });

const stage = (agent: string, output: string, more = {}) => ({ agent, output, scope: output === 'code' ? 'repo' : 'task', approval: output === 'plan', ...more });
const DELIVER = [stage('planner', 'plan'), stage('developer', 'code'), stage('tester', 'tests'), stage('reviewer', 'verdict')];
const LOOP = { restartAt: 1, end: 3 };
const run = (agent: string, status: string, more: Partial<Step> = {}): Step => ({ kind: 'agent', agent, status, round: 1, ...more });
const ticket: Step = { kind: 'intake', status: 'done', label: 'Ticket' };
const finish = (push = 'pending'): Step[] => [
  { kind: 'finish', id: 'commit', status: 'pending' },
  { kind: 'human', id: 'confirm-push', status: push },
  { kind: 'finish', id: 'publish', status: 'pending', label: 'Draft PRs' },
];
/** As plain data: the page's arrays come from its own realm. */
const score = (steps: Step[], more = {}): Score => JSON.parse(JSON.stringify(page.scoreOf!({ steps, stages: DELIVER, reviewLoop: LOOP, auto: false, answers: [], fits: Infinity, ...more }))) as Score;
/** Each column in a word: its cards by repo or agent, each with its status. */
const words = (cols: Col[]) => cols.map((c) => c.nodes.map((n) => `${n.step.repo ?? n.step.agent ?? n.step.id ?? n.step.kind}:${n.step.status}`).join(' '));

test('score: a lane per repo in one column, your decisions between, no card for a commit to come', () => {
  const steps = [ticket, run('planner', 'done'), run('developer', 'running', { repo: 'api' }), run('developer', 'pending', { repo: 'web' }), run('tester', 'pending'), run('reviewer', 'pending'), ...finish()];
  const s = score(steps, { answers: [{ id: 'approve-plan', at: '2026-01-01T10:31:00Z' }] });
  assert.deepEqual(words(s.cols), ['intake:done', 'planner:done', 'approve-plan:done', 'api:running web:pending', 'tester:pending', 'reviewer:pending', 'confirm-push:pending', 'publish:pending']);
  assert.deepEqual(s.cols.map((c) => c.head), ['Ticket', 'Plan', 'You', 'Build, a lane per repo', 'Test', 'Review', 'You', 'Done']);
  assert.ok(s.cols.every((c) => !c.loop), 'no frame before a fix round');
});

test('score: the approval of the plan shows before it is asked, once while it waits, and not at all when skipped', () => {
  const rest = [run('developer', 'pending', { perRepo: true }), run('tester', 'pending')];
  assert.equal(words(score([ticket, run('planner', 'running'), ...rest]).cols)[2], 'approve-plan:pending');
  const waits = score([ticket, run('planner', 'done'), { kind: 'human', id: 'approve-plan', status: 'waiting' }, ...rest]);
  assert.deepEqual(words(waits.cols).filter((w) => w.startsWith('approve-plan')), ['approve-plan:waiting']);
  assert.ok(!words(score([ticket, run('planner', 'done'), ...rest], { auto: true }).cols).some((w) => w.startsWith('approve')));
});

test('score: a fix round takes the place of the round before, which stays behind its card, and frames the loop', () => {
  const steps = [
    ticket, run('planner', 'done'),
    run('developer', 'done', { repo: 'api', key: 'a1' }), run('developer', 'done', { repo: 'web', key: 'w1' }), run('tester', 'done', { key: 't1' }), run('reviewer', 'done', { key: 'r1' }),
    run('developer', 'running', { repo: 'api', round: 2, key: 'a2' }), run('tester', 'pending', { round: 2 }), run('reviewer', 'pending', { round: 2 }), ...finish(),
  ];
  const s = score(steps);
  assert.equal(s.round, 2);
  assert.deepEqual(words(s.cols).slice(3, 6), ['api:running web:done', 'tester:pending', 'reviewer:pending']);
  assert.deepEqual(s.cols[3]!.nodes[0]!.past.map((x) => x.key), ['a1']);
  assert.deepEqual(s.cols.map((c) => c.loop), [false, false, false, true, true, true, false, false]);
});

test('score: another try of a step replaces it; what failed shows so until it runs again; the same agent later is a step of its own', () => {
  const failed = [ticket, run('planner', 'done'), run('developer', 'failed', { repo: 'api', key: 'a1' })];
  assert.equal(words(score([...failed, run('developer', 'next', { repo: 'api' })]).cols)[3], 'api:failed');
  const again = score([...failed, run('developer', 'running', { repo: 'api', key: 'a2' })]).cols[3]!;
  assert.deepEqual([again.nodes[0]!.step.key, again.nodes[0]!.past[0]!.key], ['a2', 'a1']);
  const stages = [stage('developer', 'code'), stage('reviewer', 'verdict'), stage('developer', 'code')];
  const twice = score([ticket, run('developer', 'done', { repo: 'api' }), run('reviewer', 'done'), run('developer', 'running', { repo: 'api' })], { stages, reviewLoop: null });
  assert.deepEqual(words(twice.cols), ['intake:done', 'api:done', 'reviewer:done', 'api:running']);
});

test('score: agents of a Parallel stand side by side, and a question waits after the step that asked it', () => {
  const stages = [stage('reviewer', 'verdict', { group: 1 }), stage('security-reviewer', 'verdict', { group: 1 }), stage('developer', 'code')];
  const s = score([ticket, run('reviewer', 'done'), run('security-reviewer', 'done'), { kind: 'human', id: 'gate-failure', status: 'waiting', label: 'Checks are red' }, run('developer', 'pending', { perRepo: true })], { stages, reviewLoop: null });
  assert.deepEqual(words(s.cols), ['intake:done', 'reviewer:done security-reviewer:done', 'gate-failure:waiting', 'developer:pending']);
  assert.equal(s.cols[1]!.head, 'Review, side by side');
});

test('score: a long scenario folds what is over first, then what is far ahead; what runs and the end stay', () => {
  const names = Array.from({ length: 14 }, (_, i) => `a${i}`);
  const stages = names.map((n) => stage(n, 'audit'));
  const at = (n: number) => names.map((a, i) => run(a, i < n ? 'done' : i === n ? 'running' : 'pending'));
  for (const n of [0, 1, 5, 9, 13]) {
    const s = score([ticket, ...at(n)], { stages, reviewLoop: null, fits: 8 });
    const cards = s.cols.length + (s.before.length ? 1 : 0) + (s.ahead.length ? 1 : 0);
    assert.ok(cards <= 8, `${cards} cards with step ${n} running`);
    assert.ok(words(s.cols).includes(`a${n}:running`));
    assert.match(words(s.cols).at(-1)!, /^a13:/);
    assert.equal(s.before.length + s.cols.length + s.ahead.length, 15, 'nothing is lost');
    assert.ok(s.before.every((c) => c.nodes.every((x) => x.step.status === 'done')) && s.ahead.every((c) => c.nodes.every((x) => x.step.status === 'pending')));
  }
});

const PIPELINE = { mode: 'full', stages: DELIVER, reviewLoop: { ...LOOP, fixers: ['developer'], reviewers: ['reviewer'], maxRounds: 3 } };

test('task screen: a lane opens its run, a waiting decision leads to its question, and more than three repos are one card', async () => {
  const lanes = ['api', 'web', 'pricing', 'mailer'].map((repo, i) => run('developer', i ? 'done' : 'running', { repo, key: `k-${repo}` }));
  const { regions } = await taskScreen({ pipeline: PIPELINE, steps: [ticket, run('planner', 'done', { key: 'p' }), ...lanes, ...finish('waiting')] }, { shell: { plural: (n: number, w: string) => `${n} ${w}s`, stepName: (s: Step) => `${s.agent} @ ${s.repo}` } });
  const way = regions['task-way']!;
  assert.match(way, /4 repos<\/span><span class="score-line">3 of 4 done/);
  assert.equal([...way.matchAll(/class="score-row [^>]*data-key="k-(\w+)"/g)].map((m) => m[1]).join(), 'api,web,pricing,mailer');
  assert.match(way, /class="score-card s-waiting k-human[^>]*data-action="to-checkpoint"/);
  const two = await taskScreen({ pipeline: PIPELINE, steps: [ticket, ...lanes.slice(0, 2)] });
  assert.equal([...two.regions['task-way']!.matchAll(/class="score-card [^>]*data-action="select-step" data-key="k-/g)].length, 2);
});

test('task screen: a fix round says which one it is, and the runs of a step are there to switch between', async () => {
  const steps = [ticket, run('developer', 'done', { repo: 'api', key: 'a1' }), run('reviewer', 'done', { key: 'r1' }), run('developer', 'running', { repo: 'api', round: 2, key: 'a2' }), run('reviewer', 'pending', { round: 2 })];
  const { regions, view } = await taskScreen({ pipeline: PIPELINE, steps, maxRounds: 3 });
  assert.match(regions['task-way']!, /class="score-round">.*?Round 2 of 3</);
  view.actions['select-step']!({ dataset: { key: 'a1' } });
  assert.match(regions['transcript-head']!, /class="tab active" data-action="select-step" data-key="a1">Round 1<.*data-key="a2">Round 2 <span class="run-now">now/s);
});

/** The shell's helpers a card reads, as the page has them. */
const WORDS = {
  plural: (n: number, w: string) => `${n} ${n === 1 ? w : `${w}s`}`,
  dur: (ms: number) => `${ms / 60000}m`,
  money: (n: number) => `$${n}`,
  stepName: (s: Step) => [s.agent, s.repo].filter(Boolean).join(' @ '),
};
/** The cards of a way: each one's classes, title, line, and what it does. */
const cardsOf = (way: string) =>
  [...way.matchAll(/<button class="score-card ([^"]*)" (.*?) title="[^"]*">.*?<span class="score-name">(.*?)<\/span>(?:<span class="score-line">(.*?)<\/span><\/span>|<\/span>)<\/button>/gs)].map((m) => ({ cls: m[1]!, does: m[2]!, title: m[3]!, line: m[4] ?? '' }));
const wayOf = async (steps: object[], more: object = {}) => (await taskScreen({ pipeline: PIPELINE, steps, ...more }, { shell: WORDS })).regions['task-way']!;

test('task screen: a card says how its step ended: the time it took, the verdict, the checks, what was found, the failure', async () => {
  const at = { startedAt: '2026-01-01T10:00:00Z', endedAt: '2026-01-01T10:05:00Z', key: 'k' };
  const line = async (more: object, status = 'done') => {
    const { cls, line: said } = cardsOf(await wayOf([ticket, { ...run('tester', status), ...at, ...more }])).at(-1)!;
    return [said.replace(/<i data-icon="(\w+)"><\/i>/g, '[$1] '), / s-(\w+)/.exec(` ${cls}`)![1]];
  };
  assert.deepEqual(await line({}), ['[check] 5m', 'done']);
  assert.deepEqual(await line({ startedAt: undefined }), ['[check] done', 'done']);
  assert.deepEqual(await line({ gateRuns: [{ status: 'fail' }, { status: 'pass' }] }), ['[check] 5m', 'done'], 'the last run of the checks counts');
  assert.deepEqual(await line({ gateRuns: [{ status: 'pass' }, { status: 'fail' }] }), ['[check] checks are red', 'done']);
  assert.deepEqual(await line({ verdict: { status: 'approved', blocking: 0 } }), ['[check] approved', 'done']);
  assert.deepEqual(await line({ verdict: { status: 'changes_requested', blocking: 2 } }), ['2 blockers', 'done'], 'no tick on a review that asks for changes');
  assert.deepEqual(await line({ audit: { findings: 1 } }), ['[check] 1 finding', 'done']);
  assert.deepEqual(await line({}, 'failed'), ['[alert] failed', 'failed']);
  assert.deepEqual(await line({}, 'interrupted'), ['[alert] interrupted', 'interrupted']);
  assert.deepEqual(await line({ startedAt: '1970-01-01T00:00:01Z' }, 'running'), ['<span data-since="1000"></span>', 'running'], 'a running one counts its time');
});

test('task screen: a card to come says where it runs, or that it runs again', async () => {
  const line = async (step: Step) => cardsOf(await wayOf([ticket, step], { maxRounds: 3 })).at(-1)!;
  assert.equal((await line(run('developer', 'pending', { repo: 'api' }))).line, 'developer');
  assert.equal((await line(run('developer', 'pending', { perRepo: true }))).line, 'per repo');
  assert.equal((await line({ ...run('tester', 'pending'), allRepos: true } as Step)).line, 'all repos');
  assert.equal((await line(run('reviewer', 'pending'))).line, '3 rounds');
  assert.equal((await line(run('reviewer', 'pending', { round: 2 }))).line, 'again');
  assert.match((await line(run('tester', 'pending'))).does, /^disabled/, 'there is nothing of it to open yet');
});

test('task screen: your decisions say what was asked, and when you said yes', async () => {
  const human = async (id: string, status: string, more: object = {}) => {
    const c = cardsOf(await wayOf([ticket, run('planner', 'done', { key: 'p' }), { kind: 'human', id, status, ...more }])).find((x) => x.cls.includes('k-human') && x.cls.includes(`s-${status}`))!;
    return [c.title, c.line];
  };
  assert.deepEqual(await human('approve-plan', 'waiting'), ['Approve', 'the plan']);
  assert.deepEqual(await human('confirm-push', 'waiting'), ['Confirm', 'the push']);
  assert.deepEqual(await human('approve-step', 'waiting'), ['Approve', 'the result']);
  assert.deepEqual(await human('gate-failed', 'waiting', { label: 'Red checks' }), ['Red checks', 'waits for you']);
  const [title, time] = await human('approve-plan', 'done', { endedAt: '2026-01-01T10:05:00Z' });
  assert.equal(title, 'Approved');
  assert.match(time!, /^\d{1,2}:05/);
});

test('task screen: the way starts with what the task came from, by its name when it has one', async () => {
  const first = async (source: object | null) => cardsOf(await wayOf([ticket, run('planner', 'pending')], { source }))[0]!;
  assert.deepEqual([(await first(null)).title, (await first({ kind: 'text', label: 'x' })).title, (await first({ kind: 'jira', label: 'CP-7' })).title], ['Description', 'Description', 'CP-7']);
  assert.equal((await first(null)).line, 'read');
});

test('task screen: a long scenario puts what is over in one card with what it cost, and what is far ahead in another', async () => {
  const agents = ['planner', 'architect', 'developer', 'tester', 'reviewer', 'auditor', 'writer', 'verifier', 'packager', 'closer', 'checker', 'sender'];
  const stages = agents.map((a) => stage(a, 'report'));
  const way = (upTo: number) => wayOf([ticket, ...agents.map((a, i) => run(a, i < upTo ? 'done' : i === upTo ? 'running' : 'pending', { ...(i <= upTo && { key: `k-${a}` }), ...(i < upTo && { costUsd: 0.5 }) })), ...finish()], { pipeline: { mode: 'full', stages, reviewLoop: null } });
  const late = await way(8);
  const before = /So far<\/div>.*?<span class="score-name">(\d+) done<\/span><span class="score-line">\$([\d.]+)</s.exec(late)!;
  assert.ok(Number(before[1]) > 1, 'more than one folded');
  assert.ok(Number(before[2]) > 0);
  assert.match(late, /class="score-row [^>]*data-action="select-step" data-key="k-planner"/, 'each is still a click away');
  assert.match(late, /score-card s-running[^>]*data-key="k-packager"/, 'what runs has its own card');
  const early = await way(0);
  assert.doesNotMatch(early, /So far/);
  assert.match(early, /Then<\/div>.*?<span class="score-name">\d+ more<\/span><span class="score-line">to come</s);
});

test('task screen: agents of one step past three are one card that says agents, red when one of them failed', async () => {
  const stages = ['a', 'b', 'c', 'e'].map((x) => stage(x, 'verdict', { group: 1 }));
  const way = await wayOf([ticket, ...['a', 'b', 'c', 'e'].map((x, i) => run(x, i ? 'done' : 'failed', { key: x }))], { pipeline: { mode: 'full', stages, reviewLoop: null } });
  assert.match(way, /<button class="score-card k-agent s-failed"[^>]*>.*?4 agents<\/span><span class="score-line">3 of 4 done/s);
});

test('task screen: two tries of a step in one round are told apart by number, and one run has nothing to switch', async () => {
  const { regions, view } = await taskScreen({ pipeline: PIPELINE, steps: [ticket, run('planner', 'done', { key: 'p' }), run('tester', 'failed', { key: 't1' }), run('tester', 'done', { key: 't2' })] }, { shell: WORDS });
  view.actions['select-step']!({ dataset: { key: 't2' } });
  assert.match(regions['transcript-head']!, /data-key="t1">Run 1<.*data-key="t2">Run 2</s);
  view.actions['select-step']!({ dataset: { key: 'p' } });
  assert.doesNotMatch(regions['transcript-head']!, /tabs runs/);
});

test('task screen: a task without steps has no way', async () => {
  assert.equal(await wayOf([]), '');
});

test('task screen: the way goes across or down, as you chose: down, every step has its own card; its button turns it and keeps the choice', async () => {
  const agents = ['planner', 'architect', 'developer', 'tester', 'reviewer', 'auditor', 'writer', 'verifier', 'packager', 'closer', 'checker', 'sender'];
  const long = { pipeline: { mode: 'full', stages: agents.map((a) => stage(a, 'report')), reviewLoop: null }, steps: [ticket, ...agents.map((a) => run(a, 'done', { key: a })), ...finish()] };
  const across = await taskScreen(long, { shell: WORDS });
  assert.match(across.regions['task-way']!, /^<div class="score {2}">.*So far.*data-action="turn-way" aria-label="Show the steps top to bottom"/s);

  const overview: { taskWay: string } = { taskWay: 'down' };
  const attempts: unknown[] = [];
  let saves: null | undefined = null;
  const down = await taskScreen(long, { shell: { ...WORDS, attempt: async (...a: unknown[]) => (attempts.push(JSON.parse(JSON.stringify(a))), saves) }, overview });
  const way = down.regions['task-way']!;
  assert.match(way, /^<div class="score tall ">.*aria-label="Show the steps left to right"/s);
  assert.doesNotMatch(way, /So far|Then</, 'a column has room for them all');
  for (const a of agents) assert.match(way, new RegExp(`score-card[^>]*data-key="${a}"`));

  await down.view.actions['turn-way']!({});
  assert.deepEqual(attempts, [['updateSetting', { key: 'taskWay', value: 'across' }]]);
  assert.match(down.regions['task-way']!, /^<div class="score {2}">/);
  saves = undefined;
  await down.view.actions['turn-way']!({});
  assert.match(down.regions['task-way']!, /^<div class="score {2}">/, 'a choice that was not saved is taken back');

  const phone = await taskScreen(long, { shell: { ...WORDS, PHONE: true } });
  assert.doesNotMatch(phone.regions['task-way']!, /turn-way/, 'the phone may not change a setting');
});
