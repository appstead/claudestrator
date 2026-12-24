// The task screen of a task from an issue (the branch its plan will make, as the engine names it), and of a reviewed
// pull request (what would be posted, with each finding to untick).
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { branchName } from '../src/machine';
import type { TaskState } from '../src/types';
import { sent, taskScreen } from './helpers/task-page';

/** The plan waiting for approval, of a task from `source`. */
const planScreen = (taskId: string, source: Record<string, unknown> | null) => ({
  taskId,
  source,
  branch: branchName({ taskId, source: source ?? { kind: 'text' }, plan: { type: 'feat', slug: 'validate-signup' } } as unknown as TaskState),
  status: { key: 'waiting', tone: 'you', label: 'Approve the plan', resumable: false },
  checkpointFull: { id: 'approve-plan' as const, options: ['approve', 'change', 'stop'], at: 'now' },
  checkpointContext: { format: 'markdown' as const, text: '## Summary\n\nDo it.' },
  plan: { type: 'feat', slug: 'validate-signup', title: 'validate signup', repos: [{ name: 'api', mode: 'full' }], openQuestions: [] },
});

/** The branch among the task's details. */
const branchChip = (html: string): string => {
  const m = html.match(/<span>Branch<\/span><div><span class="mono small">([^<]*)</);
  assert.ok(m, 'a branch among the details');
  return m[1]!;
};

test('task page: a task from an issue shows the branch with its id, as the engine makes it', async () => {
  const cases: [string, Record<string, unknown> | null, string][] = [
    ['api-12', { kind: 'github', label: 'acme/api#12', url: 'https://github.com/acme/api/issues/12' }, 'feat/api-12-validate-signup'],
    ['web-3', { kind: 'gitlab', label: 'acme/web#3', url: 'https://gitlab.com/acme/web/-/issues/3' }, 'feat/web-3-validate-signup'],
    ['ENG-7', { kind: 'linear', label: 'ENG-7', url: 'https://linear.app/acme/issue/ENG-7' }, 'feat/ENG-7-validate-signup'],
    ['CP-1', { kind: 'jira', label: 'CP-1' }, 'feat/CP-1-validate-signup'],
    ['DOC-42', { kind: 'confluence', label: 'Confluence page' }, 'feat/validate-signup'],
    ['T-20261109-1200', { kind: 'text', label: 'Description' }, 'feat/validate-signup'],
    ['T-20261109-1201', null, 'feat/validate-signup'],
  ];
  for (const [taskId, source, branch] of cases) {
    const { regions } = await taskScreen(planScreen(taskId, source));
    assert.equal(branchChip(regions['task-aside']!), branch, `${source ? String(source.kind) : 'no source'}`);
  }
});

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** Unticks a finding, as a click on its box does. */
const untick = (view: Awaited<ReturnType<typeof taskScreen>>['view'], ...ids: string[]) => ids.forEach((id) => view.changes['rv-pick']!({ checked: false, dataset: { id } }));

const POST_REVIEW = {
  taskId: 'api-pr-12',
  source: { kind: 'pr', label: 'acme/api#12', url: 'https://github.com/acme/api/pull/12' },
  status: { key: 'waiting', tone: 'you', label: 'Post the review', resumable: false },
  checkpointFull: { id: 'post-review', options: ['post', 'skip'], at: 'now' },
  checkpointContext: {
    format: 'markdown',
    text: 'Posted to https://github.com/acme/api/pull/12 as you choose, not before.',
    review: {
      url: 'https://github.com/acme/api/pull/12',
      repo: 'api',
      head: 'feat/cap',
      items: [
        { id: '0.0', agent: 'reviewer', severity: 'major', problem: 'bet() never checks <CAP>', fix: 'refuse x > CAP', path: 'src/cap.js', line: 2, inline: true },
        { id: '1.0', agent: 'appsec-reviewer', severity: 'minor', problem: 'log the refusal', inline: false },
      ],
    },
  },
};

test('task page: a reviewed pull request asks before its review is posted, and shows what would be', async () => {
  const { regions } = await taskScreen(POST_REVIEW, { shell: { plural } });
  const cp = regions['task-checkpoint']!;
  assert.match(regions['task-head']!, /<h2>2 findings<\/h2>/);
  assert.match(cp, /data-change="rv-pick" data-id="0\.0" checked><span class="rv-body"><b>bet\(\) never checks &lt;CAP&gt;<\/b><span class="rv-where"><code>src\/cap\.js:2<\/code><span>reviewer<\/span><\/span><span class="rv-more"><b>Fix:<\/b> refuse x &gt; CAP<\/span><\/span><span class="rv-sev sev-major">major<\/span>/, 'escaped, ticked');
  assert.match(cp, /data-id="1\.0" checked>[\s\S]*>in the summary<\/span>/, 'one whose line the pull request did not change');
  assert.match(cp, /<summary>As it would be posted<\/summary>[\s\S]*<div class="doc-frame"><div class="markdown"><p>Posted to [^<]* as you choose, not before\.<\/p>/);
  assert.match(cp, /<b>2 of 2 picked<\/b>/);
  assert.match(cp, /data-option="skip"[^>]*>Finish without fixing<\/button>[\s\S]*data-option="post">[\s\S]*?Post the review<\/button>/);
  assert.match(cp, /class="btn primary you" data-action="fix-review-terminal"[^>]*>[\s\S]*?Fix 2 in terminal/);

  assert.match(cp, /data-action="fix-review" title="[^"]*from the pull request's branch feat\/cap[^"]*">[\s\S]*?Fix in new task<\/button>/);

  const none = await taskScreen({ ...POST_REVIEW, checkpointContext: { ...POST_REVIEW.checkpointContext, review: { url: 'u', repo: 'api', head: 'feat/cap', items: [] } } });
  assert.match(none.regions['task-checkpoint']!, /Only the summary with the reviewers' verdicts would go\./);
  assert.doesNotMatch(none.regions['task-checkpoint']!, /fix-review/, 'nothing to fix');
});

test('task page: Fix in new task opens a delivery task with the ticked findings, on the pull request\'s branch', async () => {
  const routes: unknown[] = [];
  const shell = { go: (route: unknown) => routes.push(JSON.parse(JSON.stringify(route))) };
  const ticked = await taskScreen({ ...POST_REVIEW, title: 'Cap bets' }, { shell });
  untick(ticked.view, '1.0');
  await ticked.view.actions['fix-review']!({});
  assert.deepEqual(routes, [
    {
      name: 'home',
      scenario: 'deliver',
      compose: [
        'Fix what the review of https://github.com/acme/api/pull/12 found (Cap bets)',
        '',
        'In the repo api, on the pull request\'s branch: start from feat/cap (baseBranch "feat/cap"), so this fix\'s PR goes into it.',
        '',
        '- [major] src/cap.js:2 bet() never checks <CAP> → refuse x > CAP',
      ].join('\n'),
    },
  ], 'the unticked one is left out');
  assert.deepEqual(sent(ticked.calls), [], 'the review is not answered: it still waits to be posted or finished');

  const unticked = await taskScreen(POST_REVIEW, { shell });
  untick(unticked.view, '0.0', '1.0');
  await unticked.view.actions['fix-review']!({});
  assert.equal(routes.length, 1, 'nothing ticked: no task');
});

test('task page: posting sends the findings you unticked, and skipping sends none', async () => {
  const button = () => ({ dataset: { option: 'post' }, classList: { add() {}, remove() {} } });
  const posting = await taskScreen(POST_REVIEW);
  untick(posting.view, '1.0');
  assert.match(posting.regions['task-checkpoint']!, /<b>1 of 2 picked<\/b>[\s\S]*Fix 1 in terminal/);
  await posting.view.actions.answer!(button());
  assert.deepEqual(sent(posting.calls), [['answer', { taskId: 'api-pr-12', checkpointId: 'post-review', option: 'post', at: 'now', omit: ['1.0'] }]]);

  const all = await taskScreen(POST_REVIEW);
  await all.view.actions.answer!(button());
  assert.deepEqual(sent(all.calls), [['answer', { taskId: 'api-pr-12', checkpointId: 'post-review', option: 'post', at: 'now' }]], 'everything ticked: nothing left out');

  const skipping = await taskScreen(POST_REVIEW);
  untick(skipping.view, '1.0');
  await skipping.view.actions.answer!({ ...button(), dataset: { option: 'skip' } });
  assert.deepEqual(sent(skipping.calls), [['answer', { taskId: 'api-pr-12', checkpointId: 'post-review', option: 'skip', at: 'now' }]]);
});

test('task page: a ticket with sub-tasks lists them as Jira names them, and asks whether they become tasks', async () => {
  const { regions } = await taskScreen({
    taskId: 'CP-1124',
    source: { kind: 'jira', label: 'CP-1124', url: 'https://acme.atlassian.net/browse/CP-1124' },
    status: { key: 'waiting', tone: 'you', label: 'Sub-tasks', resumable: false },
    checkpointFull: { id: 'split', options: ['continue', 'both', 'close'], at: 'now' },
    checkpointContext: { format: 'markdown', text: '', subtasks: [{ key: 'CP-1164', summary: '[BE] seeds <per round>', type: 'Sub-task' }] },
  });
  const cp = regions['task-checkpoint']!;
  assert.match(regions['task-head']!, /<h2>The ticket has sub-tasks<\/h2>/);
  assert.match(cp, /<div class="split-list"><div class="split-row">[\s\S]*?<b>CP-1164<\/b><span class="tt-title">\[BE\] seeds &lt;per round&gt;<\/span><span class="muted small">Sub-task<\/span><\/div><\/div>/, 'not a task yet: nothing to open');
  const order = ['This ticket and its sub-tasks', 'Only its sub-tasks', 'Only this ticket'].map((l) => cp.indexOf(l));
  assert.ok(order.every((i, k) => i > 0 && (k === 0 || i > order[k - 1]!)), `its three answers, the suggested one last: ${order.join(', ')}`);
});

test('task page: a ticket that split as it was read (an older task) lists its sub-tasks, each opening its task', async () => {
  const { regions } = await taskScreen({
    taskId: 'CP-1124',
    source: { kind: 'jira', label: 'CP-1124', url: 'https://acme.atlassian.net/browse/CP-1124' },
    status: { key: 'waiting', tone: 'you', label: 'Sub-tasks', resumable: false },
    checkpointFull: { id: 'split', options: ['continue', 'both', 'close'], at: 'now' },
    checkpointContext: { format: 'markdown', text: '', children: ['CP-1164', 'CP-1165'] },
  });
  const cp = regions['task-checkpoint']!;
  assert.match(cp, /<div class="split-list"><button class="split-row" data-action="open-task" data-id="CP-1164">[\s\S]*?<b>CP-1164<\/b>[\s\S]*?<button class="split-row" data-action="open-task" data-id="CP-1165">/);
  assert.match(cp, /data-option="continue" data-kind="primary"[^>]*>[\s\S]*?Only this ticket<\/button>/);
  assert.match(cp, /data-option="close"[^>]*>[\s\S]*?Only its sub-tasks<\/button>/);
});

/** The task screen with the shell's awake menu recorded: what it was drawn with, and the picks it turns into choices. */
async function awakeScreen(screen: Record<string, unknown>) {
  const drawn: unknown[] = [];
  const shell = {
    awakeMenu: (opts: unknown) => (drawn.push(JSON.parse(JSON.stringify(opts))), '<span class="awake-menu"></span>'),
    awakePick: (v: string) => (v === 'run' ? { minutes: null } : v === 'off' ? null : { minutes: Number(v) }),
    awakeHours: (v: string) => (Number(v) > 0 ? { minutes: Math.round(Number(v) * 60) } : null),
    closeMenus: () => {},
  };
  return { ...(await taskScreen(screen, { shell })), drawn };
}

test('task page: a running task offers to keep the computer awake, shows what it has left, and changes or stops it', async () => {
  const running = { status: { key: 'running', tone: 'accent', label: 'Running', group: 'running', resumable: false } };
  const off = await awakeScreen({ ...running, awake: null });
  assert.deepEqual(off.drawn, [{ scope: 'task', choice: null, until: null }]);

  const unlimited = await awakeScreen({ ...running, awake: { until: null } });
  assert.deepEqual(unlimited.drawn, [{ scope: 'task', choice: { minutes: null }, until: null }], 'as long as it runs');

  const until = Date.now() + 90 * 60_000;
  const timed = await awakeScreen({ ...running, awake: { until } });
  const [opts] = timed.drawn as { scope: string; choice: { minutes: number }; until: number }[];
  assert.equal(opts!.until, until);
  assert.ok(Math.abs(opts!.choice.minutes - 90) <= 1, 'what it has left, in minutes');

  const done = await awakeScreen({ status: { key: 'done', tone: 'ok', label: 'Done', group: 'done', resumable: false }, awake: null });
  assert.deepEqual(done.drawn, [], 'a finished task has nothing to keep awake');

  await timed.view.actions['task-awake']!({ dataset: { minutes: '120' } });
  await timed.view.actions['task-awake']!({ dataset: { minutes: 'off' } });
  await timed.view.changes['task-awake-hours']!({ value: '1.5' });
  await timed.view.changes['task-awake-hours']!({ value: 'soon' });
  assert.deepEqual(sent(timed.calls), [
    ['setAwake', { taskId: 'T-1', awake: { minutes: 120 } }],
    ['setAwake', { taskId: 'T-1', awake: null }],
    ['setAwake', { taskId: 'T-1', awake: { minutes: 90 } }],
  ], 'hours that are no number send nothing');
});

test('task page: a task never run is started with Start, one stopped is resumed', async () => {
  const notStarted = await taskScreen({ status: { key: 'ready', tone: 'muted', label: 'Not started', group: 'stopped', resumable: true }, phase: 'intake', checkpointFull: null });
  assert.match(notStarted.regions['task-header'] ?? '', /data-action="run"><i data-icon="play"><\/i>Start<\/button>/);
  const stopped = await taskScreen({ status: { key: 'ready', tone: 'muted', label: 'Ready to continue', group: 'stopped', resumable: true }, phase: 'stages', checkpointFull: null });
  assert.match(stopped.regions['task-header'] ?? '', /data-action="run"><i data-icon="play"><\/i>Resume<\/button>/);
});

test('task page: a queued task says what it waits for, starts by itself, and can be stopped instead of retried', async () => {
  const queued = { status: { key: 'queued', tone: 'muted', label: 'Queued', group: 'running', resumable: false }, queued: 'CP-1504 is running and branch mode shares your checkouts', phase: 'intake', checkpointFull: null };
  const branch = await taskScreen({ ...queued, canUseWorktree: true });
  const header = branch.regions['task-header'] ?? '';
  assert.match(header, /data-action="stop"><i data-icon="stop"><\/i>Stop<\/button>/);
  assert.doesNotMatch(header, /data-action="run"/, 'no Retry or Start: it starts by itself');
  const alerts = branch.regions['task-alerts'] ?? '';
  assert.match(alerts, /<b>Queued: it starts by itself once nothing holds it back\.<\/b><div class="small">CP-1504 is running and branch mode shares your checkouts\. Or start it now in a separate worktree/);
  assert.match(alerts, /data-action="use-worktree">[\s\S]*?Run in a worktree<\/button>/);
  assert.doesNotMatch(alerts, /banner error/, 'nothing failed');
  const worktree = await taskScreen({ ...queued, gitMode: 'worktree', queued: 'CP-1504 is running, as many tasks as limits.parallelTasks (1) allows' });
  assert.match(worktree.regions['task-alerts'] ?? '', /limits\.parallelTasks \(1\) allows\.<\/div>/);
  assert.doesNotMatch(worktree.regions['task-alerts'] ?? '', /switch Git mode|use-worktree/, 'worktrees already: nothing to switch');
});

test('task page: each repo of a queued task has its own list of branches, on where it would start; only another pick is sent', async () => {
  const queued = { status: { key: 'queued', tone: 'muted', label: 'Queued', group: 'running', resumable: false }, queued: 'CP-1 is running', canUseWorktree: true, phase: 'intake', checkpointFull: null };
  const starts = [
    { repo: 'api', base: 'main', branches: ['main', 'release/<2>'] },
    { repo: 'web', base: 'develop', branches: ['main'] },
  ];
  const t = await taskScreen(queued, { starts });
  await new Promise((r) => setTimeout(r, 0));
  const lists = (t.regions['task-alerts'] ?? '').match(/<select[\s\S]*?<\/select>/g) ?? [];
  assert.equal(lists.length, 2);
  assert.match(lists[0]!, /data-repo="api"[^>]*><option value="main" selected>main<\/option><option value="release\/&lt;2&gt;" >/);
  assert.match(lists[1]!, /data-repo="web"[^>]*><option value="develop" selected>develop<\/option><option value="main" >/, 'its base is offered though origin was not seen to have it');

  const pick = (repo: string, value: string) => t.view.changes['worktree-base']!({ value, dataset: { repo } });
  const start = () => t.view.actions['use-worktree']!({});
  await start();
  pick('api', 'release/<2>');
  pick('web', 'main');
  await start();
  pick('api', 'main');
  await start();
  assert.deepEqual(sent(t.calls), [
    ['useWorktree', { taskId: 'T-1' }],
    ['useWorktree', { taskId: 'T-1', bases: { api: 'release/<2>', web: 'main' } }],
    ['useWorktree', { taskId: 'T-1', bases: { web: 'main' } }],
  ]);
  await t.view.load(false);
  assert.match(t.regions['task-alerts'] ?? '', /data-repo="web"[^>]*><option value="develop" >develop<\/option><option value="main" selected>/, 'the pick stays as the screen refreshes');
});

test("task page: a split ticket's sub-tasks are listed with their titles and states, as the side rail has them", async () => {
  const card = (taskId: string, title: string) => ({ taskId, title, status: { label: 'Not started' } });
  const { regions } = await taskScreen(
    {
      taskId: 'CP-1124',
      status: { key: 'waiting', tone: 'you', label: 'Sub-tasks', resumable: false },
      checkpointFull: { id: 'split', options: ['continue', 'both', 'close'], at: 'now' },
      checkpointContext: { format: 'markdown', text: '', children: ['CP-1164', 'CP-1165'] },
    },
    { overview: { tasks: [card('CP-1164', 'CP-1164 [BE] RNG: seeds <per round>'), card('CP-1165', 'CP-1165 [FE] RNG panel')] } },
  );
  const cp = regions['task-checkpoint']!;
  assert.match(cp, /<b>CP-1164<\/b><span class="tt-title">\[BE\] RNG: seeds &lt;per round&gt;<\/span><span class="muted small">Not started<\/span>/, 'its key once, the title escaped');
  assert.match(cp, /<b>CP-1165<\/b><span class="tt-title">\[FE\] RNG panel<\/span>/);
});

/** The plan of `planScreen` with open questions: one with other answers and a task its default leaves out. */
const QUESTIONS = [
  { question: 'Exact match or a /24 <network>?', default: 'exact match', options: ['a /24 network', 'a /16 network'], followUp: 'A back-office setting per operator' },
  { question: 'Log the mismatch?', default: 'yes, as a metric' },
];
const questionScreen = (blocking = false) => {
  const screen = planScreen('CP-514', { kind: 'jira', label: 'CP-514' });
  return { ...screen, title: 'Bind the session to the IP', plan: { ...screen.plan, openQuestions: QUESTIONS.map((q, i) => ({ ...q, ...(blocking && i === 0 && { blocking: true }) })) } };
};
const radio = (q: number, value: string) => ({ dataset: { q: String(q) }, value });

test("task page: a plan's questions are answered in place, the planner's answer picked; approving goes with them", async () => {
  const { regions, view, calls } = await taskScreen(questionScreen());
  const cp = regions['task-checkpoint']!;
  assert.match(cp, /<input type="radio" name="q-0" value="default" data-change="q-pick" data-q="0" checked><span class="q-label">exact match <span class="muted small">the planner's answer<\/span><\/span>/);
  assert.match(cp, /name="q-0" value="o0" data-change="q-pick" data-q="0" ><span class="q-label">a \/24 network<\/span>/);
  assert.match(cp, /name="q-0" value="own"[^>]*><span class="q-label">Write an answer<\/span>/);
  assert.doesNotMatch(cp, /id="q-own-0"/, 'the box for your own words opens once you pick it');
  assert.match(cp, /Exact match or a \/24 &lt;network&gt;\?/, 'escaped');
  assert.match(cp, /Left for a task of its own: A back-office setting per operator<\/span><button class="btn sm" data-action="q-new-task" data-q="0"/);
  assert.doesNotMatch(cp, /data-action="q-new-task" data-q="1"/, 'only where the default leaves one');
  assert.match(cp, /data-option="approve" data-kind="primary"/, "approve goes with the planner's answers");
  await view.actions.answer!({ dataset: { option: 'approve' }, classList: { add() {}, remove() {} } });
  assert.deepEqual(sent(calls), [['answer', { taskId: 'CP-514', checkpointId: 'approve-plan', option: 'approve', at: 'now' }]], 'nothing for the planner to read');
});

test('task page: another answer, or one in your words, revises the plan with all the answers first', async () => {
  const { regions, view, calls } = await taskScreen(questionScreen());
  view.changes['q-pick']!(radio(0, 'o0'));
  let cp = regions['task-checkpoint']!;
  assert.doesNotMatch(cp, /data-option="approve"/, 'not approved past your answers');
  assert.match(cp, /data-option="change" data-kind="primary"[^>]*>[\s\S]*?Revise the plan with your answers<\/button>/);
  view.inputs['q-own']!({ dataset: { q: '1' }, value: 'no, only a log line' });
  cp = regions['task-checkpoint']!;
  assert.match(cp, /name="q-1" value="own"[^>]*checked[\s\S]*?<input class="input sm q-own" id="q-own-1" data-input="q-own" data-q="1"/, 'writing picks your own answer');
  await view.actions.answer!({ dataset: { option: 'change' }, classList: { add() {}, remove() {} } });
  assert.deepEqual(sent(calls), [['answer', {
    taskId: 'CP-514',
    checkpointId: 'approve-plan',
    option: 'change',
    feedback: 'My answers to the open questions of the plan:\n1. Exact match or a /24 <network>?\n   → a /24 network (my pick)\n2. Log the mismatch?\n   → no, only a log line (in my words)',
    at: 'now',
  }]]);

  // Back to the planner's answers: approving is there again; an empty answer of your own counts as its.
  view.changes['q-pick']!(radio(0, 'default'));
  view.inputs['q-own']!({ dataset: { q: '1' }, value: '  ' });
  assert.match(regions['task-checkpoint']!, /data-option="approve" data-kind="primary"/);
});

test('task page: a question that waits for you sends the answers, the proposed ones too, with the revision', async () => {
  const { regions, view, calls } = await taskScreen(questionScreen(true));
  const cp = regions['task-checkpoint']!;
  assert.match(regions['task-head']!, /<h2>The plan needs your answer<\/h2>/);
  assert.match(cp, /exact match <span class="muted small">the planner's proposal<\/span>/);
  assert.match(cp, /data-option="change" data-kind="primary"[^>]*>[\s\S]*?Answer and revise the plan<\/button>/);
  await view.actions.answer!({ dataset: { option: 'change' }, classList: { add() {}, remove() {} } });
  const [answer] = sent(calls) as [string, { feedback: string }][];
  assert.equal(answer![1].feedback, "My answers to the open questions of the plan:\n1. Exact match or a /24 <network>?\n   → exact match (your answer, kept)\n2. Log the mismatch?\n   → yes, as a metric (your answer, kept)", 'no words of your own needed');
});

/** The menu of the plan's other ways on, and what is drawn before and after it. */
const planActions = (html: string) => {
  const m = html.match(/<div class="cp-actions"><button class="btn cp-say"[^>]*>.*?<\/button><span class="menu-wrap cp-more">([\s\S]*?)<\/div><\/span>([\s\S]*?)<\/div>/);
  assert.ok(m, 'the plan has a menu of its other ways on before its answers');
  const opts = (s: string) => [...s.matchAll(/data-(?:option|action)="([^"]+)"/g)].map((x) => x[1]).filter((o) => o !== 'answer' && o !== 'eff-menu');
  return { menu: opts(m[1]!), bar: opts(m[2]!) };
};

test('task page: a plan is sent back or approved in its bar, posting to Jira and Refine in terminal wait in the menu, Stop is in the header', async () => {
  const jira = { ...planScreen('CP-514', { kind: 'jira', label: 'CP-514' }), checkpointFull: { id: 'approve-plan' as const, options: ['approve', 'approve-post', 'change', 'stop'], at: 'now' } };
  const { regions } = await taskScreen(jira);
  assert.deepEqual(planActions(regions['task-checkpoint']!), { menu: ['approve-post', 'refine-plan'], bar: ['change', 'approve'] });
  assert.match(regions['task-header']!, /data-action="answer" data-option="stop"/);
  assert.match(regions['task-checkpoint']!, /<button data-action="refine-plan"[^>]*><i data-icon="terminal"><\/i>Refine in terminal<\/button>/);
  const plain = await taskScreen(planScreen('T-9', null));
  assert.deepEqual(planActions(plain.regions['task-checkpoint']!), { menu: ['refine-plan'], bar: ['change', 'approve'] });
  assert.match(plain.regions['task-checkpoint']!, /id="cp-feedback"/);
  // Another checkpoint keeps its buttons as they were.
  const step = await taskScreen({ ...planScreen('T-9', null), checkpointFull: { id: 'approve-step' as const, options: ['approve', 'retry', 'stop'], at: 'now', step: { stage: 1, agent: 'developer' } }, checkpointContext: { format: 'markdown' as const, text: 'Done.' } });
  assert.doesNotMatch(step.regions['task-checkpoint']!, /cp-more|refine-plan/);
  assert.match(step.regions['task-checkpoint']!, /data-option="retry" data-kind="secondary"/);
});

test('task page: a revision with your answers takes the place of approving', async () => {
  const { regions, view } = await taskScreen(questionScreen());
  view.changes['q-pick']!(radio(0, 'o0'));
  assert.deepEqual(planActions(regions['task-checkpoint']!), { menu: ['refine-plan'], bar: ['change'] });
});

test('task page: Refine in terminal opens the terminal over the plan and says to approve it here after', async () => {
  const toasts: unknown[] = [];
  const { view, calls } = await taskScreen(planScreen('T-9', null), { shell: { toast: (...a: unknown[]) => toasts.push(a) } });
  await view.actions['refine-plan']!({});
  assert.deepEqual(sent(calls), [['refinePlan', { taskId: 'T-9' }]]);
  assert.deepEqual(toasts, [['Claude Code opened in a terminal with the plan. Once it is as you want it, approve it here.', 'ok']]);
  // A terminal over the plan says what is next.
  const { regions } = await taskScreen({ ...planScreen('T-9', null), terminals: [{ id: 't1', kind: 'plan', title: 'Plan · T-9', taskId: 'T-9', state: 'done', since: 0 }] });
  assert.match(regions['task-alerts']!, /Plan · T-9 finished its turn\.<\/b> Once the plan is as you want it, approve it here\./);
});

test("task page: New task starts the work a question's answer leaves out, with where it came from", async () => {
  const routes: unknown[] = [];
  const { view } = await taskScreen(questionScreen(), { shell: { go: (r: unknown) => routes.push(JSON.parse(JSON.stringify(r))) } });
  view.changes['q-pick']!(radio(0, 'o1'));
  view.actions['q-new-task']!({ dataset: { q: '0' } });
  assert.deepEqual(routes, [{ name: 'home', scenario: 'deliver', compose: 'A back-office setting per operator\n\nLeft out of CP-514 (Bind the session to the IP) by its plan.\nThe question there: Exact match or a /24 <network>?\nIts answer: a /16 network' }]);
});

test("task page: Why? opens what the engine says holds the task, and closes it again; a task with nothing to say has none", async () => {
  const why = [
    { code: 'ready', text: 'Nothing runs it now: Resume goes on from where it is.' },
    { code: 'busy', text: 'A Resume now would not start: T-2 is running, as many tasks as limits.parallelTasks (1) allows; resume T-1 when one of them finishes.' },
  ];
  const { regions, view, S } = await taskScreen({ status: { key: 'ready', tone: 'muted', label: 'Ready to continue', group: 'stopped', resumable: true }, phase: 'stages', checkpointFull: null, why });
  assert.match(regions['task-header']!, /<button class="chip why-toggle" data-action="why" aria-expanded="false"[^>]*><i data-icon="info"><\/i>Why\?<\/button>/);
  assert.doesNotMatch(regions['task-alerts']!, /Why it is here/, 'closed until asked');

  await view.actions.why!({});
  assert.equal(S.ui.whyOpen, true);
  assert.match(regions['task-header']!, /aria-expanded="true"/);
  assert.match(regions['task-alerts']!, /<b>Why it is here<\/b><ul><li data-code="ready">Nothing runs it now: Resume goes on from where it is\.<\/li><li data-code="busy">A Resume now would not start: T-2 is running/);
  await view.actions.why!({});
  assert.doesNotMatch(regions['task-alerts']!, /Why it is here/);

  const done = await taskScreen({ status: { key: 'done', tone: 'ok', label: 'Done', group: 'done', resumable: false }, why: [] }, { ui: { whyOpen: true } });
  assert.doesNotMatch(done.regions['task-header']!, /why-toggle/);
  assert.doesNotMatch(done.regions['task-alerts']!, /Why it is here/);
});

/** A delivery that opened draft PRs in two repos, in a group, with the PR review scenario there. */
const PUBLISHED = {
  taskId: 'CP-1089',
  status: { key: 'done', tone: 'ok', label: 'PRs opened', group: 'done', resumable: false },
  phase: 'done',
  outcome: 'published',
  checkpointFull: null,
  group: { id: 'g1', type: 'epic', label: 'Crash' },
  prs: { api: 'https://github.com/acme/api/pull/12', web: 'https://github.com/acme/web/pull/7' },
};
const WITH_PR_REVIEW = { config: { ok: true, custom: [{ id: 'pr-review' }] } };

test('task page: the draft PRs a delivery opened are listed to review, each ticked, a reviewed one not and linked to its review', async () => {
  const fresh = await taskScreen(PUBLISHED, { overview: WITH_PR_REVIEW });
  const card = fresh.regions['task-result']!;
  assert.match(card, /<h2>Review the pull requests<\/h2>/);
  assert.match(card, /<input type="checkbox" data-change="prr-pick" data-url="https:\/\/github\.com\/acme\/api\/pull\/12" checked>[\s\S]*?<b>api<\/b>/);
  assert.match(card, /data-url="https:\/\/github\.com\/acme\/web\/pull\/7" checked>[\s\S]*?<b>web<\/b>/);
  assert.match(card, /data-action="review-prs"><i data-icon="play"><\/i>Review 2 PRs<\/button>/);

  const review = { taskId: 'api-pr-12', createdAt: '2026-12-01', source: { kind: 'pr', label: 'acme/api#12', url: 'https://github.com/acme/api/pull/12/' }, status: { label: 'Waiting' } };
  const reviewed = await taskScreen(PUBLISHED, { overview: { ...WITH_PR_REVIEW, tasks: [review] } });
  const again = reviewed.regions['task-result']!;
  assert.match(again, /data-url="https:\/\/github\.com\/acme\/api\/pull\/12">[\s\S]*?<button class="chip" data-action="open-task" data-id="api-pr-12" title="Its review: Waiting">/, 'unticked, with its review a click away');
  assert.match(again, /Review 1 PR<\/button>/);

  const others = [
    await taskScreen({ ...PUBLISHED, outcome: 'local', prs: {} }, { overview: WITH_PR_REVIEW }),
    await taskScreen(PUBLISHED, { overview: { config: { ok: true, custom: [] } } }),
  ];
  for (const o of others) assert.doesNotMatch(o.regions['task-result'] ?? '', /Review the pull requests/, 'kept local, or no PR review scenario here: nothing to review');
});

test('task page: Review starts a PR review task for each pull request ticked, in the delivery\'s group as the delivery has it', async () => {
  const screen = await taskScreen(PUBLISHED, { overview: WITH_PR_REVIEW });
  await screen.view.actions['review-prs']!({});
  assert.deepEqual(sent(screen.calls), [
    ['start', { text: 'https://github.com/acme/api/pull/12', scenario: 'pr-review', groupOf: 'CP-1089' }],
    ['start', { text: 'https://github.com/acme/web/pull/7', scenario: 'pr-review', groupOf: 'CP-1089' }],
  ]);

  const one = await taskScreen(PUBLISHED, { overview: WITH_PR_REVIEW });
  await one.view.changes['prr-pick']!({ checked: false, dataset: { url: 'https://github.com/acme/web/pull/7' } });
  assert.match(one.regions['task-result']!, /data-url="https:\/\/github\.com\/acme\/web\/pull\/7">/, 'drawn unticked');
  assert.match(one.regions['task-result']!, /Review 1 PR<\/button>/);
  await one.view.actions['review-prs']!({});
  assert.deepEqual(sent(one.calls), [['start', { text: 'https://github.com/acme/api/pull/12', scenario: 'pr-review', groupOf: 'CP-1089' }]], 'the unticked one is left out');

  const { group: _none, ...alone } = PUBLISHED;
  const ungrouped = await taskScreen(alone, { overview: WITH_PR_REVIEW });
  await ungrouped.view.actions['review-prs']!({});
  assert.deepEqual((sent(ungrouped.calls) as [string, unknown][]).map(([, p]) => p), [
    { text: 'https://github.com/acme/api/pull/12', scenario: 'pr-review' },
    { text: 'https://github.com/acme/web/pull/7', scenario: 'pr-review' },
  ], 'in no group: none asked for');
});

/** The shell with the host answering `start` as `answer` says (null: refused), and the toasts and routes recorded. */
function startingShell(answer: (text: string) => { taskId: string; created: boolean } | null, during?: () => void, overview?: () => void) {
  const toasts: [string, string][] = [];
  const routes: unknown[] = [];
  const started: unknown[] = [];
  let overviews = 0;
  const shell = {
    attempt: async (method: string, params: { text: string }) => {
      started.push(JSON.parse(JSON.stringify([method, params])));
      if (during) during();
      return answer(params.text);
    },
    toast: (text: string, kind: string) => toasts.push([text, kind]),
    go: (route: unknown) => routes.push(JSON.parse(JSON.stringify(route))),
    loadOverview: async () => {
      overviews++;
      if (overview) overview();
    },
  };
  return { shell, toasts, routes, started, overviews: () => overviews };
}

const API_PR = 'https://github.com/acme/api/pull/12';
const WEB_PR = 'https://github.com/acme/web/pull/7';
const reviewCard = (taskId: string, url: string, createdAt: string) => ({ taskId, createdAt, source: { kind: 'pr', label: taskId, url }, status: { label: 'Running' } });

test('task page: once the reviews start, they are said, the overview is read again, and each PR shows its review, unticked', async () => {
  // The host has the two reviews now: the overview read again lists them.
  const reviews = () => void ((screen.S.overview as Record<string, unknown>).tasks = [reviewCard('api-pr-12', API_PR, '2026-12-02T10:00:00Z'), reviewCard('web-pr-7', WEB_PR, '2026-12-02T10:00:01Z')]);
  const s = startingShell((text) => ({ taskId: text === API_PR ? 'api-pr-12' : 'web-pr-7', created: true }), undefined, reviews);
  const screen = await taskScreen(PUBLISHED, { overview: WITH_PR_REVIEW, shell: s.shell });
  await screen.view.changes['prr-pick']!({ checked: true, dataset: { url: WEB_PR } });
  await screen.view.actions['review-prs']!({});
  assert.deepEqual(s.toasts, [['Started 2 reviews: api-pr-12, web-pr-7', 'ok']]);
  const card = screen.regions['task-result']!;
  assert.match(card, /data-url="https:\/\/github\.com\/acme\/api\/pull\/12">[\s\S]*?data-id="api-pr-12"/, 'unticked, with its review');
  assert.match(card, /data-url="https:\/\/github\.com\/acme\/web\/pull\/7">[\s\S]*?data-id="web-pr-7"/, 'what you ticked is forgotten: reviewed now, unticked');
  assert.match(card, /data-action="review-prs" disabled>[\s\S]*?Review 0 PRs<\/button>/, 'nothing left to review');
  assert.equal(s.overviews(), 1);
  assert.deepEqual(s.routes, [], 'the screen stays: the reviews are a click away');
});

test('task page: a review that cannot start leaves the others to, and only those started are said', async () => {
  const s = startingShell((text) => (text === API_PR ? null : { taskId: 'web-pr-7', created: true }));
  const screen = await taskScreen(PUBLISHED, { overview: WITH_PR_REVIEW, shell: s.shell });
  await screen.view.actions['review-prs']!({});
  assert.deepEqual(s.started.map((x) => (x as [string, { text: string }])[1].text), [API_PR, WEB_PR], 'the second after the first was refused');
  assert.deepEqual(s.toasts, [['Started web-pr-7', 'ok']]);

  const none = startingShell(() => null);
  const refused = await taskScreen(PUBLISHED, { overview: WITH_PR_REVIEW, shell: none.shell });
  await refused.view.actions['review-prs']!({});
  assert.deepEqual(none.toasts, [], 'the host said why (attempt shows it); nothing started, nothing more to say');
  assert.equal(none.overviews(), 0);
  assert.match(refused.regions['task-result']!, /Review 2 PRs<\/button>/, 'still ticked, to try again');
});

test('task page: while the reviews start, the boxes and the button wait; with nothing ticked the button is off and says so', async () => {
  let drawn = '';
  const s = startingShell(() => ({ taskId: 'x', created: true }), () => (drawn ||= screen.regions['task-result']!));
  const screen = await taskScreen(PUBLISHED, { overview: WITH_PR_REVIEW, shell: s.shell });
  await screen.view.actions['review-prs']!({});
  assert.match(drawn, /data-url="https:\/\/github\.com\/acme\/api\/pull\/12" checked disabled>/);
  assert.match(drawn, /class="btn primary sm busy" data-action="review-prs" disabled>/);
  assert.doesNotMatch(screen.regions['task-result']!, /busy|checked disabled/, 'over once they started');

  const off = startingShell(() => null);
  const empty = await taskScreen(PUBLISHED, { overview: WITH_PR_REVIEW, shell: off.shell });
  await empty.view.changes['prr-pick']!({ checked: false, dataset: { url: API_PR } });
  await empty.view.changes['prr-pick']!({ checked: false, dataset: { url: WEB_PR } });
  assert.match(empty.regions['task-result']!, /data-action="review-prs" disabled>[\s\S]*?Review 0 PRs<\/button>/);
  await empty.view.actions['review-prs']!({});
  assert.deepEqual(off.started, [], 'nothing ticked: nothing started');
  assert.deepEqual(off.toasts, [['Tick the pull requests to review', 'warn']]);
});

test('task page: a pull request reviewed more than once links to its latest review', async () => {
  const tasks = [reviewCard('api-pr-12', API_PR, '2026-12-01T10:00:00Z'), reviewCard('api-pr-12-3', API_PR, '2026-12-02T09:00:00Z'), reviewCard('api-pr-12-2', API_PR, '2026-12-01T18:00:00Z')];
  const { regions } = await taskScreen(PUBLISHED, { overview: { ...WITH_PR_REVIEW, tasks } });
  const ids = [...regions['task-result']!.matchAll(/data-action="open-task" data-id="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(ids, ['api-pr-12-3']);
});

/** A run that failed because these repos were not ready. */
const notReady = (blocked: Record<string, unknown>[]) => ({
  status: { key: 'failed', tone: 'error', label: 'Failed', resumable: true },
  error: { code: 'repos_not_ready', message: 'some repos are not ready; nothing was changed', blocked },
});

test('task page: a repo that is not a git repository says where it was looked for, not to commit or stash', async () => {
  const { regions } = await taskScreen(notReady([{ kind: 'not_repo', repo: 'creatio', dir: '/ws/creatio', problem: 'not a git repository' }]));
  const html = regions['task-alerts']!;
  assert.match(html, /\/ws\/creatio/);
  assert.match(html, /data-action="open-config"/);
  assert.doesNotMatch(html, /Commit or stash/);
});

test('task page: uncommitted changes ask to commit or stash them', async () => {
  const { regions } = await taskScreen(notReady([{ kind: 'dirty', repo: 'api', dir: '/ws/api', problem: 'uncommitted changes', files: ['a.ts'] }]));
  const html = regions['task-alerts']!;
  assert.match(html, /Commit or stash/);
  assert.doesNotMatch(html, /data-action="open-config"/);
});

test("task screen: a task that closes a readiness check's gaps closes the check's tab, unless the check still waits for you", async () => {
  const result = { kind: 'readiness', verdict: 'not_ready', met: 0, summaries: [], work: [], criteria: [{ criterion: 'Caps apply', status: 'not_met', evidence: '', files: [], agent: 'verifier' }], gaps: [] };
  const goes = async (group: string, key: string) => {
    const routes: { closes?: string; scenario?: string; compose?: string }[] = [];
    const { view, regions } = await taskScreen({ taskId: 'CP-7-check', title: 'Caps', result, status: { key, tone: 'warn', label: 'Not ready', group, resumable: false } }, { shell: { go: (r: object) => void routes.push(r), plural: (n: number, w: string) => `${n} ${w}` } });
    assert.match(regions['task-form']!, /data-action="fix-gaps"[\s\S]*Start a task for the gap/);
    view.actions['fix-gaps']!({});
    return routes[0]!;
  };
  const over = await goes('done', 'done');
  assert.deepEqual([over.scenario, over.closes], ['deliver', 'CP-7-check']);
  assert.match(over.compose!, /Close what the readiness check found:\n- Caps apply/);
  assert.equal((await goes('attention', 'waiting')).closes, undefined);
});

test('task screen: a readiness report puts what is missing first, filters to it, and folds what is met', async () => {
  const crit = (criterion: string, status: string) => ({ criterion, status, evidence: `why ${criterion}`, files: ['web/cart.vue:88'], agent: 'verifier' });
  const met = Array.from({ length: 8 }, (_, i) => crit(`m${i}`, 'met'));
  const result = { kind: 'readiness', verdict: 'not_ready', met: 8, summaries: [], work: [{ repo: 'api', ref: 'main, 4f2c1a9' }], criteria: [...met, crit('Caps apply to `bet()`', 'not_met')], gaps: [{ severity: 'high', problem: 'Nothing caps it. Bets go through.', fix: 'check it', agent: 'verifier' }] };
  const { regions, view } = await taskScreen({ result, source: { kind: 'jira', label: 'CP-7', url: 'u' }, status: { key: 'done', tone: 'warn', label: 'Not ready', group: 'done', resumable: false } }, { shell: { plural } });
  const report = () => regions['task-result']!;
  assert.match(regions['task-head']!, /<h2>Not yet: 1 criterion is missing<\/h2>/);
  assert.match(report(), /<div class="criteria"><div class="crit s-not_met">[\s\S]*?<b>Caps apply to <code>bet\(\)<\/code><\/b>[\s\S]*?why Caps[\s\S]*?<code>web\/cart\.vue:88<\/code>/);
  assert.match(report(), /<summary>3 more are met<\/summary>/);
  assert.match(report(), /<b>Nothing caps it<\/b><div class="muted">Bets go through\. <b>Fix:<\/b> check it<\/div>/);
  assert.match(regions['task-form']!, /Put the report on the ticket[\s\S]*What was read[\s\S]*main, 4f2c1a9/);
  view.actions['crit-filter']!({ dataset: { id: 'missing' } });
  assert.doesNotMatch(report(), /s-met/);
  const ready = await taskScreen({ result: { ...result, verdict: 'ready', gaps: [], criteria: met }, status: { key: 'done', tone: 'ok', label: 'Ready', group: 'done', resumable: false } }, { shell: { plural } });
  assert.match(ready.regions['task-head']!, /Ready: all 8 criteria are met/);
  assert.doesNotMatch(ready.regions['task-form']!, /fix-gaps/);
});

test('task screen: a review keeps the diff its reviewers read on a tab, a file at a time', async () => {
  const changes = [{ repo: 'api', path: 'src/cap.js', state: 'new', added: 1, removed: 0 }];
  const { regions, view } = await taskScreen({ ...POST_REVIEW, checkpointContext: { ...POST_REVIEW.checkpointContext, changes } }, { patches: { 'src/cap.js': { patch: '@@ -0,0 +1 @@\n+const CAP = 5;\n', cut: false } } });
  assert.match(regions['task-head']!, /data-tab="diff">Diff<\/button>/);
  assert.equal(regions['tab-diff'], undefined, 'read only when you open it');
  view.actions.tab!({ dataset: { tab: 'diff' } });
  await new Promise((r) => setImmediate(r));
  assert.match(regions['tab-diff']!, /cf-line add[\s\S]*const CAP = 5;/);
});

test('task screen: the ticket has its tab, with what you typed; before the task starts it says when it is written', async () => {
  const { regions, view } = await taskScreen({ ticket: '# Cap <bets>', input: 'cap & log' });
  view.actions.tab!({ dataset: { tab: 'ticket' } });
  assert.match(regions['tab-ticket']!, /<p># Cap &lt;bets&gt;<\/p>[\s\S]*What you typed<\/summary><pre[^>]*>cap &amp; log</);
  const draft = await taskScreen({ ticket: '', input: 'cap' });
  draft.view.actions.tab!({ dataset: { tab: 'ticket' } });
  assert.match(draft.regions['tab-ticket']!, /The ticket is written when the task starts\./);
});

test('task screen: Follow live goes from an earlier step to the one at work; the question is one press away from any tab', async () => {
  let scrolled = 0;
  const step = (key: string, agent: string, status: string) => ({ key, agent, status, title: agent });
  const running = { status: { key: 'running', tone: 'accent', label: 'Working', resumable: false }, live: { key: 'dev-1', agent: 'developer' }, steps: [step('plan-1', 'planner', 'done'), step('dev-1', 'developer', 'running')] };
  const $ = (sel: string) => (sel === '#view' ? { innerHTML: '' } : sel === '.checkpoint' ? { scrollIntoView: () => void scrolled++ } : null);
  const { regions, view } = await taskScreen(running, { shell: { $ } });
  view.actions['select-step']!({ dataset: { key: 'plan-1' } });
  assert.match(regions.lanes!, /data-action="follow"/, 'the planner on screen while the developer works');
  view.actions.follow!({});
  assert.doesNotMatch(regions.lanes!, /data-action="follow"/);
  view.actions['to-checkpoint']!({});
  assert.equal(scrolled, 1);
});
