// Home (page/home.ts): its title, which says what waits for you, and a task's card. Taken from the compiled page.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

import { pageViews } from './helpers/page-view';

const page = fs.readFileSync(path.join(__dirname, '..', 'page', 'home.js'), 'utf8');
const start = page.indexOf('const COUNT_WORDS');
const end = page.indexOf('views.home = {');
assert.ok(start > 0 && end > start, 'the cards are where the test looks for them');

const esc = (s: unknown): string => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
interface Home { homeTitle(tasks: object[]): string; finishedRow(tasks: object[]): string; taskCard(t: object): string; appsHtml(o: object): string }
const ui: { showFinished?: boolean } = {};
const { homeTitle, finishedRow, taskCard, appsHtml } = vm.runInNewContext(`(() => { ${page.slice(start, end)}\n return { homeTitle, finishedRow, taskCard, appsHtml }; })()`, {
  S: { ui },
  PHONE: false,
  window: { CS: { menuMark: (m: { plugin: string }) => `<img alt="${m.plugin}">` } },
  esc,
  icon: (name: string) => `<i data-icon="${name}"></i>`,
  money: (n: number) => `$${n}`,
  ago: () => 'just now',
  plural: (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`,
  scInfo: (id: string) => ({ label: `scenario ${id}` }),
  newDot: () => '',
  miniSteps: () => '',
  sevCounts: (c: { major?: number }) => `<sev>${c.major}</sev>`,
}) as Home;

const task = (key: string, more: object = {}) => ({ taskId: 'T-1', title: 'Add <caps>', scenario: 'deliver', status: { key, label: `is ${key}`, tone: 'muted', group: 'running', resumable: false }, error: null, checkpoint: null, live: null, prs: {}, mini: [], cost: 0, updatedAt: new Date().toISOString(), ...more });
const inGroup = (group: string, n = 1) => Array.from({ length: n }, () => task(group, { status: { key: group, label: '', tone: 'muted', group, resumable: false } }));
const button = (html: string) => /<button class="([^"]+)" data-action="([^"]+)"[^>]*>(?:<i[^>]*><\/i>)?([^<]*)</.exec(html)?.slice(1);

test('home: the title counts what waits for you, else what is worked on, else says nothing waits', () => {
  assert.equal(homeTitle([...inGroup('attention'), ...inGroup('running', 3)]), 'One task is waiting for you');
  assert.equal(homeTitle(inGroup('attention', 2)), 'Two tasks are waiting for you');
  assert.equal(homeTitle(inGroup('attention', 9)), 'Nine tasks are waiting for you');
  assert.equal(homeTitle(inGroup('attention', 12)), '12 tasks are waiting for you', 'past nine a number');
  assert.equal(homeTitle([...inGroup('running'), ...inGroup('done')]), 'One task is being worked on');
  assert.equal(homeTitle(inGroup('done', 4)), 'Nothing waits for you');
  assert.equal(homeTitle([]), 'What should the team do first?');
});

test('home: a card has one button, for what the task needs next', () => {
  const waits = (id?: string) => button(taskCard(task('waiting', { checkpoint: id ? { id, hint: 'Look' } : null })));
  assert.deepEqual(waits('approve-plan'), ['btn you', 'open-task', 'Read the plan']);
  assert.deepEqual(waits('confirm-push'), ['btn you', 'open-task', 'Review and push']);
  assert.deepEqual(waits('gate-failed'), ['btn you', 'open-task', 'Decide']);
  const resumable = (key: string, phase: string) => button(taskCard(task(key, { phase, status: { key, label: '', tone: 'muted', group: 'paused', resumable: true } })));
  assert.deepEqual(resumable('stopped', 'agents'), ['btn', 'run', 'Resume']);
  assert.deepEqual(resumable('ready', 'intake'), ['btn', 'run', 'Start']);
  for (const key of ['running', 'queued']) assert.deepEqual(button(taskCard(task(key))), ['btn ghost', 'stop', 'Stop'], key);
  assert.match(taskCard(task('running')), /data-action="open-task" data-id="T-1">Watch</);
  assert.doesNotMatch(taskCard(task('queued')), /Watch/, 'nothing to watch yet');
  assert.equal(button(taskCard(task('done'))), undefined, 'a finished one has none');
});

test('home: one line says how a task is: its error first, then what it queues for, what it asks, what its agent does', () => {
  const line = (more: object, key = 'running') => /<div class="tc-(error|line)">(?:<i[^>]*><\/i>)?([^<]*)</.exec(taskCard(task(key, more)))?.slice(1);
  const all = { error: { message: 'red & broken' }, queued: 'the checkouts', checkpoint: { id: 'x', hint: 'Pick one' }, live: { text: 'Editing a.ts' } };
  assert.deepEqual(line(all), ['error', 'red &amp; broken']);
  assert.deepEqual(line({ ...all, error: null }), ['line', 'Queued: the checkouts']);
  assert.deepEqual(line({ ...all, error: null, queued: undefined }), ['line', 'Pick one']);
  assert.deepEqual(line({ live: all.live }), ['line', 'Editing a.ts']);
  assert.deepEqual(line({ live: all.live }, 'stopped'), ['line', 'is stopped'], 'what an agent did last is not said of a stopped task');
});

test('home: the facts tell a task from another: its id, else its ticket or branch, its group, scenario, branch, cost and pull requests, only those it has', () => {
  const facts = (more: object) => /<span class="tc-facts">(.*?)<\/span><\/div>/s.exec(taskCard(task('stopped', more)))![1];
  assert.equal(facts({}), '<span class="mono">T-1</span> · just now');
  assert.equal(facts({ group: { jira: 'CP-7', label: 'Tower' }, scenario: 'audit', branch: 'feat/x', cost: 2 }), 'CP-7 · scenario audit · feat/x · $2 · just now', 'its ticket names it, not its id');
  assert.match(facts({ group: { label: 'Docs' }, scenario: 'mine', scenarioLabel: 'My way' })!, / · Docs · My way · /);
  const html = taskCard(task('running', { live: { text: 'x', since: 42 }, prs: { api: 'https://x/pull/1' }, result: { kind: 'audit', counts: { major: 3 } } }));
  assert.match(html, /<span data-since="42"><\/span>/, 'a running one counts its time');
  assert.match(html, /data-action="open-url" data-url="https:\/\/x\/pull\/1"><i data-icon="pr"><\/i>api</);
  assert.match(html, /<sev>3<\/sev>/);
  assert.match(html, /Add &lt;caps&gt;/);
});

test('home: the finished tasks are one row, which says how many today and shows them on request', () => {
  assert.equal(finishedRow(inGroup('running')), '');
  const old = inGroup('done').map((t) => ({ ...t, updatedAt: '2020-01-01T00:00:00Z' }));
  assert.match(finishedRow([...inGroup('done', 2), ...old]), /<b>2 finished today · 3 in all<\/b>.*data-action="see-finished"/s);
  assert.match(finishedRow(old), /<b>1 task finished<\/b>/);
});

test("home: a status has a shape of its own, and only a running one turns", () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'page', 'app.js'), 'utf8');
  const from = app.indexOf('function statusMark');
  const mark = vm.runInNewContext(`(() => { ${app.slice(from, app.indexOf('const taskMenu', from))}\n return statusMark; })()`, { icon: (name: string, cls = '') => `${name} ${cls}`.trim() }) as (t: object) => string;
  const of = (key: string, tone: string, group: string) => mark({ status: { key, tone, group } });
  assert.equal(of('running', 'accent', 'running'), 'loader turning');
  assert.equal(of('queued', 'muted', 'running'), 'circle-dashed');
  assert.equal(of('waiting', 'you', 'attention'), 'hand');
  assert.equal(of('running', 'you', 'attention'), 'hand', 'a running one that asks your permission');
  assert.equal(of('failed', 'error', 'attention'), 'circle-x');
  assert.equal(of('interrupted', 'warn', 'attention'), 'alert');
  assert.equal(of('stopped', 'muted', 'stopped'), 'circle-pause');
  assert.equal(of('done', 'ok', 'done'), 'circle-check');
  assert.equal(of('handed', 'muted', 'done'), 'circle-check');
});

test("home: what the apps have for you: each with the first of it, which opens the app at it; one with nothing is not there", () => {
  const menu = (plugin: string) => ({ plugin, file: `/p/${plugin}`, title: plugin, pages: [{ page: 'first', title: 'First' }] });
  const o = { pluginMenus: [menu('githor'), menu('jiraffe'), menu('cchand')], pluginNews: {
    '/p/githor': { title: '3 to review', count: 3, tone: 'plain', items: [{ page: 'pulls', id: 'api#1', title: 'Rate <limits>', text: 'api #1', action: 'Review' }, { page: 'pulls', title: 'Two' }, { page: 'pulls', title: 'Three' }] },
    '/p/cchand': { title: 'A session asks', count: 1, tone: 'you', items: [{ page: 'sessions', id: 's1', title: 'Which currency?', action: 'Answer' }] },
  } };
  const html = appsHtml(o);
  assert.deepEqual([...html.matchAll(/<img alt="(\w+)">/g)].map((m) => m[1]), ['githor', 'cchand']);
  assert.match(html, /<b>Rate &lt;limits&gt;<\/b><span>api #1<\/span><\/div><button class="btn sm" data-action="plugin-page" data-file="\/p\/githor" data-page="pulls" data-id="api#1">Review</);
  assert.equal((html.match(/<li>/g) ?? []).length, 3, 'two of each at most');
  // The one button of a narrow panel: at the thing itself when there is only one, else at the app.
  assert.match(html, /home-app-open" data-action="plugin-page" data-file="\/p\/githor" data-page="pulls">Open</);
  assert.match(html, /home-app-open" data-action="plugin-page" data-file="\/p\/cchand" data-page="sessions" data-id="s1">Answer</);
  assert.equal(appsHtml({ ...o, pluginNews: {} }), '');
});

test("home: a task of another machine shows what it asks, with its answers; one on its way elsewhere is not resumed there", () => {
  const { window } = pageViews('home.js', { S: { overview: {} }, shell: { clock: () => '12:30', ago: () => 'now', PHONE: false } });
  const { machineTasks } = window.CS as { machineTasks(m: object): string };
  const task = { taskId: 'T-9', title: 'Cap <bets>', state: 'waiting', status: 'Needs you', updatedAt: 0, checkpoint: { id: 'approve-plan', text: 'The <plan>', options: ['approve', 'stop'] } };
  const html = machineTasks({ name: 'studio', state: 'connected', tasks: [task, { ...task, taskId: 'T-8', state: 'stopped', checkpoint: null, offeredTo: 'laptop' }] });
  assert.match(html, /<summary>approve-plan: what it asks<\/summary><pre[^>]*>The &lt;plan&gt;<\/pre>/);
  assert.match(html, /data-action="machine-answer" data-machine="studio" data-task="T-9" data-option="approve">approve</);
  assert.match(html, /T-8[\s\S]*to laptop/, 'one on its way elsewhere says where');
  assert.equal(html.match(/machine-resume/g), null, 'and is not resumed there');
  assert.match(machineTasks({ name: 'studio', state: 'connected', tasks: [] }), /No tasks there yet/);
});
