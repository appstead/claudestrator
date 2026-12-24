// The task screen's "Fix in chat" (page/task.ts), run here as the page runs it: the compiled script on a `window`
// of its own, with the shell (window.CS) reduced to what records what the screen draws and asks the host.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { sent, taskScreen } from './helpers/task-page';

const hookFailure = {
  status: { key: 'waiting', tone: 'you', label: 'Commit failed', resumable: false },
  checkpointFull: { id: 'hook-failure' as const, options: ['retry', 'stop'], at: 'now' },
  checkpointContext: { format: 'log' as const, text: 'api: lint said no' },
  fix: 'checkpoint' as const,
};

/** The options of the `<select data-change="…">` in some HTML: values, and which one is selected. */
function options(html: string, change: string): { values: string[]; selected: string | undefined } {
  const select = html.match(new RegExp(`<select[^>]*data-change="${change}"[^>]*>([\\s\\S]*?)</select>`));
  assert.ok(select, `a ${change} select`);
  const all = [...select[1]!.matchAll(/<option value="([^"]*)"\s*(selected)?/g)];
  return { values: all.map((m) => m[1]!), selected: all.find((m) => m[2])?.[1] };
}

test('fix page: a failure the task waits at gets Fix in chat next to its answers, with a model and an effort to pick', async () => {
  const { regions } = await taskScreen(hookFailure);
  const cp = regions['task-checkpoint']!;
  const actions = cp.match(/<div class="cp-actions">([\s\S]*)<\/section>/)![1]!;
  assert.match(actions, /data-action="fix-in-chat"[\s\S]*data-option="retry"/, 'before the answers, as one of the actions');
  assert.match(actions, /<button class="btn" data-action="fix-in-chat"[^>]*>[\s\S]*?Fix in chat<span class="fix-pick muted"><\/span><\/button>/, 'the size of the answers next to it, and nothing picked yet');
  assert.match(actions, /class="btn split-caret" data-action="eff-menu"/, 'the caret opens the menu as every menu of the page does');
  assert.deepEqual(options(cp, 'fix-model'), { values: ['inherit', 'opus', 'sonnet', 'haiku'], selected: 'inherit' });
  assert.deepEqual(options(cp, 'fix-effort'), { values: ['', 'low', 'medium', 'high', 'xhigh', 'max'], selected: '' });
  assert.match(cp, /<div class="menu fix-menu">[\s\S]*data-action="fix-in-chat"[\s\S]*Open the chat/, 'the menu starts the chat too');
  assert.doesNotMatch(regions['task-alerts']!, /fix-in-chat/, 'once: not in the banner too');
});

test('fix page: an error a run ended with gets a small Fix in chat before Retry; a decision or a sign-in gets none', async () => {
  const failed = { status: { key: 'failed', tone: 'error', label: 'Run failed', resumable: true }, error: { code: 'wrong_branch', message: 'api is on main, not the task branch feat/T-1-risk' }, fix: 'error' as const };
  const { regions } = await taskScreen(failed);
  assert.match(regions['task-alerts']!, /<div class="banner-actions"><span class="menu-wrap fix-wrap">[\s\S]*class="btn sm" data-action="fix-in-chat"[\s\S]*data-action="run">[\s\S]*Retry<\/button><\/div>/);

  const signedOut = await taskScreen({ ...failed, error: { code: 'claude_login', message: 'signed out' }, fix: null });
  assert.doesNotMatch(signedOut.regions['task-alerts']!, /fix-in-chat/);
  assert.match(signedOut.regions['task-alerts']!, /data-action="claude-login"/);

  const push = await taskScreen({ status: hookFailure.status, checkpointFull: { id: 'confirm-push', options: ['push', 'local'], at: 'now' }, checkpointContext: { format: 'log', text: '' }, fix: null });
  assert.doesNotMatch(push.regions['task-checkpoint']!, /fix-in-chat/);
  assert.doesNotMatch(push.regions['task-checkpoint']!, /left this to you/);

  const left = await taskScreen({ status: hookFailure.status, checkpointFull: { id: 'confirm-push', options: ['push', 'local'], at: 'now' }, checkpointContext: { format: 'log', text: '', widened: 'hosts <a>.dev', forUser: [{ agent: 'developer', repo: 'api', text: 'open <the> page' }] }, fix: null });
  assert.match(left.regions['task-checkpoint']!, /The sandbox was opened for this task\.[\s\S]*hosts &lt;a&gt;\.dev/);
  assert.match(left.regions['task-checkpoint']!, /The agents left this to you\.[\s\S]*<li>open &lt;the&gt; page <span class="muted">developer @ api<\/span>/);
});

test('fix page: the pick is remembered, shown on the button, and sent with the click', async () => {
  const { view, S, calls, picks } = await taskScreen(hookFailure);
  view.changes['fix-model']!({ value: 'sonnet' });
  view.changes['fix-effort']!({ value: 'high' });
  assert.deepEqual([S.ui.fixModel, S.ui.fixEffort], ['sonnet', 'high']);
  assert.equal(calls.persisted, 2, 'kept for the next failure');
  assert.deepEqual(picks.map((p) => p.textContent), ['sonnet · high', 'sonnet · high'], 'every Fix button says it, without drawing the checkpoint again');

  await view.actions['fix-in-chat']!({ closest: () => null });
  assert.deepEqual(sent(calls), [['fixInChat', { taskId: 'T-1', model: 'sonnet', effort: 'high' }]]);

  // Drawn again with the pick: it is selected, and the button says it.
  const again = await taskScreen(hookFailure, { ui: { fixModel: 'sonnet', fixEffort: 'high' } });
  assert.equal(options(again.regions['task-checkpoint']!, 'fix-model').selected, 'sonnet');
  assert.equal(options(again.regions['task-checkpoint']!, 'fix-effort').selected, 'high');
  assert.match(again.regions['task-checkpoint']!, /<span class="fix-pick muted">sonnet · high<\/span>/);
});

test("fix page: the account's defaults send no model and no effort; a model the CLI list lacks stays a choice", async () => {
  const { view, calls } = await taskScreen(hookFailure, { ui: { fixModel: 'inherit', fixEffort: 'bogus' } });
  await view.actions['fix-in-chat']!({ closest: () => null });
  assert.deepEqual(sent(calls), [['fixInChat', { taskId: 'T-1', model: 'inherit' }]], 'an effort the page does not know is not sent');

  const pinned = await taskScreen(hookFailure, { ui: { fixModel: 'claude-opus-5-5' } });
  const models = options(pinned.regions['task-checkpoint']!, 'fix-model');
  assert.equal(models.selected, 'claude-opus-5-5', 'picked before the list had it: still selected, not silently the default');
  assert.equal(models.values.at(-1), 'claude-opus-5-5');
});

test('fix page: a terminal opened for the task says what its Claude Code does, and shows it on a click', async () => {
  const term = (state: string, extra: Record<string, unknown> = {}) => ({ id: `t-${state}`, kind: 'fix', title: 'Fix · T-1', taskId: 'T-1', state, since: 0, ...extra });
  const { regions, view, calls } = await taskScreen({ ...hookFailure, terminals: [term('blocked', { note: 'Claude needs your permission to use <Bash>' }), term('done'), term('working'), term('idle')] });
  const alerts = regions['task-alerts']!;
  assert.match(alerts, /<div class="banner warn">[\s\S]*?Fix · T-1 waits for your answer<\/b><div class="small">Claude needs your permission to use &lt;Bash&gt;<\/div>[\s\S]*?class="btn sm primary" data-action="show-terminal" data-id="t-blocked"/, 'a question, its text escaped, its button first');
  assert.match(alerts, /<div class="banner info">[\s\S]*?Fix · T-1 finished its turn\.<\/b> Once the cause is fixed, retry here\./);
  assert.match(alerts, /Fix · T-1 is working…/);
  assert.match(alerts, /Fix · T-1 waits for your message\./);

  await view.actions['show-terminal']!({ dataset: { id: 't-done' } });
  assert.deepEqual(sent(calls), [['showTerminal', { id: 't-done' }]]);
});

test('fix page: red checks that wait for services show what they would run, and the yes approves them and checks again', async () => {
  const services = [{ repo: 'api', name: 'db', run: 'docker compose up', inputs: ['compose.yml'], diff: '+evil', reason: 'the agents changed compose.yml, which it reads', hash: 'h1' }];
  const drawn: unknown[] = [];
  const { regions, view, calls } = await taskScreen(
    { status: { key: 'waiting', tone: 'you', label: 'Checks are red', resumable: false }, checkpointFull: { id: 'gate-failure' as const, options: ['retry', 'continue', 'stop'], at: 'then' }, checkpointContext: { format: 'log' as const, text: 'FAIL api services: …', services }, fix: 'checkpoint' as const },
    { shell: { servicesWaitHtml: (list: unknown, action: string) => (drawn.push([list, action]), `<div data-action="${action}">waits</div>`) } }
  );
  assert.deepEqual(drawn, [[services, 'approve-services']], 'what the engine found, with the button the screen answers');
  assert.match(regions['task-checkpoint']!, /data-action="approve-services">waits<\/div><pre class="log error">FAIL api services/, 'above the red output');
  assert.match(regions['task-form']!, /data-option="retry"[\s\S]*data-action="fix-in-chat"[\s\S]*data-option="continue"[\s\S]*data-option="stop"/, 'the answers beside it');

  await view.actions['approve-services']!({ classList: { add() {}, remove() {} } });
  const sentCalls = sent(calls) as [string, Record<string, unknown>][];
  assert.deepEqual(sentCalls[0], ['approveServices', { taskId: 'T-1' }]);
  assert.equal(sentCalls[1]![0], 'answer');
  assert.deepEqual({ ...sentCalls[1]![1], feedback: undefined }, { taskId: 'T-1', checkpointId: 'gate-failure', option: 'retry', feedback: undefined, at: 'then' });
  assert.match(String(sentCalls[1]![1].feedback), /^Nothing of your work was wrong: .* Change nothing for this; hand in your report as it was/, 'the retry tells the agent its work stands');
});

/** A pull request's review that is over: posted, on a task of a group. */
const reviewed = {
  taskId: 'api-pr-12',
  source: { kind: 'pr', label: 'acme/api#12', url: 'https://github.com/acme/api/pull/12' },
  status: { key: 'done', tone: 'ok', label: 'Review posted', group: 'done', resumable: false },
  outcome: 'posted',
  checkpointFull: null,
  group: { id: 'g1', type: 'epic', label: 'Crash' },
};

test('fix page: a review that is over offers Fix in terminal, on Opus at high effort until you pick, and Review again', async () => {
  const { regions, view, calls, S } = await taskScreen(reviewed);
  const card = regions['task-result']!;
  assert.match(card, /<h2>The review is posted<\/h2>/);
  assert.match(card, /data-action="fix-review-terminal"[^>]*>[\s\S]*?Fix in terminal<span class="review-fix-pick muted">opus · high<\/span><\/button>/);
  assert.deepEqual(options(card, 'review-fix-model').selected, 'opus');
  assert.deepEqual(options(card, 'review-fix-effort').selected, 'high');
  assert.match(card, /data-action="review-again" title="A new PR review task for acme\/api#12[^"]*">[\s\S]*?Review again<\/button>/);

  await view.actions['fix-review-terminal']!({ closest: () => null });
  view.changes['review-fix-model']!({ value: 'sonnet' });
  view.changes['review-fix-effort']!({ value: 'medium' });
  assert.deepEqual([S.ui.reviewFixModel, S.ui.reviewFixEffort, S.ui.fixModel], ['sonnet', 'medium', undefined], "kept apart from Fix in chat's pick");
  await view.actions['fix-review-terminal']!({ closest: () => null });
  await view.actions['review-again']!({ disabled: false, classList: { add() {}, remove() {} } });
  assert.deepEqual(sent(calls), [
    ['fixReview', { taskId: 'api-pr-12', model: 'opus', effort: 'high' }],
    ['fixReview', { taskId: 'api-pr-12', model: 'sonnet', effort: 'medium' }],
    ['start', { text: 'https://github.com/acme/api/pull/12', scenario: 'pr-review', groupOf: 'api-pr-12' }],
  ]);

  const defaults = await taskScreen(reviewed, { ui: { reviewFixModel: 'inherit', reviewFixEffort: '' } });
  await defaults.view.actions['fix-review-terminal']!({ closest: () => null });
  assert.deepEqual(sent(defaults.calls), [['fixReview', { taskId: 'api-pr-12', model: 'inherit' }]], "the account's defaults, once picked, stay picked");

  const running = await taskScreen({ ...reviewed, status: { key: 'running', tone: 'accent', label: 'Running', group: 'running', resumable: false } });
  assert.doesNotMatch(running.regions['task-result'] ?? '', /fix-review-terminal|review-again/, 'not while it runs');
  const delivery = await taskScreen({ status: reviewed.status, source: null });
  assert.doesNotMatch(delivery.regions['task-result'] ?? '', /fix-review-terminal/, "a delivery's own task has none");
});

test('fix page: a review that asks whether to post it offers Fix in terminal too, which finishes it first with what you unticked left out', async () => {
  const items = [{ id: '0.0', agent: 'reviewer', severity: 'major', problem: 'no cap', inline: false }, { id: '1.0', agent: 'reviewer', severity: 'minor', problem: 'a name', inline: false }];
  const asks = {
    ...reviewed,
    status: { key: 'waiting', tone: 'you', label: 'Post the review', group: 'attention', resumable: false },
    outcome: undefined,
    checkpointFull: { id: 'post-review', options: ['post', 'skip'], at: 'then' },
    checkpointContext: { format: 'markdown', text: 'x', review: { url: 'u', repo: 'api', head: 'feat/cap', items } },
  };
  const box = (id: string, checked: boolean) => ({ checked, dataset: { id } });
  const button = { closest: () => null };

  const one = await taskScreen(asks, { elements: { '.rv-pick': [box('0.0', true), box('1.0', false)] } });
  assert.match(one.regions['task-checkpoint']!, /data-action="fix-review-terminal" title="Finish the review without posting it[^"]*">[\s\S]*?Fix in terminal<span class="review-fix-pick muted">opus · high<\/span>/);
  await one.view.actions['fix-review-terminal']!(button);
  assert.deepEqual(sent(one.calls), [
    ['answer', { taskId: 'api-pr-12', checkpointId: 'post-review', option: 'skip', at: 'then', omit: ['1.0'] }],
    ['fixReview', { taskId: 'api-pr-12', model: 'opus', effort: 'high' }],
  ]);

  const toasts: unknown[] = [];
  const none = await taskScreen(asks, { elements: { '.rv-pick': [box('0.0', false)] }, shell: { toast: (...t: unknown[]) => toasts.push(t) } });
  await none.view.actions['fix-review-terminal']!(button);
  assert.deepEqual(toasts, [['Tick the findings to fix', 'warn']]);
  assert.deepEqual(sent(none.calls), [], 'nothing ticked: nothing to fix, and the review still waits');

  const asked: string[] = [];
  const refused = await taskScreen(asks, { elements: { '.rv-pick': [box('0.0', true)] }, shell: { attempt: async (method: string) => void asked.push(method) } });
  await refused.view.actions['fix-review-terminal']!(button);
  assert.deepEqual(asked, ['answer'], 'an answer that did not go through opens no terminal');

  const clean = await taskScreen({ ...asks, checkpointContext: { ...asks.checkpointContext, review: { url: 'u', repo: 'api', head: 'feat/cap', items: [] } } });
  assert.doesNotMatch(clean.regions['task-checkpoint']!, /fix-review-terminal/, 'nothing found: nothing to fix');
});

test("fix page: a review's worktree, made again to fix it, can be removed from the task's menu", async () => {
  const done = await taskScreen({ ...reviewed, repos: ['api'] });
  assert.match(done.regions['task-header']!, /data-action="cleanup">[\s\S]*?Remove worktrees<\/button>/);
  const running = await taskScreen({ ...reviewed, repos: ['api'], status: { key: 'running', tone: 'accent', label: 'Running', group: 'running', resumable: false } });
  assert.doesNotMatch(running.regions['task-header']!, /data-action="cleanup"/, 'not while it runs');
  const delivery = await taskScreen({ repos: ['api'], status: reviewed.status });
  assert.doesNotMatch(delivery.regions['task-header']!, /data-action="cleanup"/, 'a delivery in your checkout has none');
});

test('fix page: the terminal of a review fix says to review the pull request again once it has pushed', async () => {
  const { regions } = await taskScreen({ ...reviewed, terminals: [{ id: 't1', kind: 'review-fix', title: 'Fix review · api-pr-12', taskId: 'api-pr-12', state: 'done', since: 0 }] });
  assert.match(regions['task-alerts']!, /Fix review · api-pr-12 finished its turn\.<\/b> Once it has pushed, review the pull request again\./);
});

test('fix page: Review again opens the new review once it starts; a review not posted says it is done; without its link there is no Review again', async () => {
  const toasts: unknown[] = [];
  const routes: unknown[] = [];
  const shell = { attempt: async () => ({ taskId: 'api-pr-12-2', created: true }), toast: (...a: unknown[]) => toasts.push(a), go: (r: unknown) => routes.push(JSON.parse(JSON.stringify(r))) };
  const { view } = await taskScreen(reviewed, { shell });
  const button = { disabled: false, busy: false, classList: { add() {}, remove() {} } };
  await view.actions['review-again']!(button);
  assert.deepEqual(toasts, [['Started api-pr-12-2', 'ok']]);
  assert.deepEqual(routes, [{ name: 'task', taskId: 'api-pr-12-2' }]);
  assert.equal(button.disabled, false, 'the button is back');

  const skipped = await taskScreen({ ...reviewed, outcome: 'completed' });
  assert.match(skipped.regions['task-result']!, /<h2>The review is done<\/h2>/);

  const noLink = await taskScreen({ ...reviewed, source: { kind: 'pr', label: 'acme/api#12' } });
  assert.match(noLink.regions['task-result']!, /fix-review-terminal/);
  assert.doesNotMatch(noLink.regions['task-result']!, /review-again/);
  await noLink.view.actions['review-again']!(button);
  assert.deepEqual(sent(noLink.calls), [], 'nothing to start it with');
});
