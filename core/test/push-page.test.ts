// The question whether to push, as the page draws it: the files and the change of one, the PR's form, sending it back.
import test from 'node:test';
import * as assert from 'node:assert/strict';

import { sent, taskScreen } from './helpers/task-page';

const PATCH = `diff --git a/src/a.ts b/src/a.ts
index 1..2 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -10,3 +10,4 @@ export function cap(
 same
-was <b>
+is <b>
+more
\\ No newline at end of file
`;
const changes = [
  { repo: 'api', path: 'src/a.ts', state: 'changed', added: 2, removed: 1 },
  { repo: 'api', path: 'src/new.ts', state: 'renamed', from: 'src/old.ts', added: 0, removed: 0 },
  { repo: 'api', path: 'logo.png', state: 'changed', added: null, removed: null },
];
const context = { format: 'log', text: 'abc feat', repos: [{ name: 'api', branch: 'feat/cap', base: 'main', files: 3, dir: '/api' }], changes, checks: [{ repo: 'api', name: 'lint', ok: true }, { repo: 'api', name: 'test', ok: true }], pr: { title: 'feat: cap', summary: 'Caps the bets.', draftOnly: false } };
const asked = (more: Record<string, unknown> = {}, options = ['push', 'push-comment', 'change', 'local']) => ({ checkpointFull: { id: 'confirm-push', options, at: 'now' }, checkpointContext: { ...context, ...more } });
const patches = { 'src/a.ts': { patch: PATCH, cut: false } };
const settle = () => new Promise((r) => setImmediate(r));
const el = (dataset: Record<string, string>, more: Record<string, unknown> = {}) => ({ dataset, classList: { add() {}, remove() {} }, ...more });

test('push page: the files with their lines, the first one open, and another read when you pick it', async () => {
  const { regions, view } = await taskScreen(asked(), { patches });
  await settle();
  const body = () => regions['task-checkpoint']!;
  assert.match(regions['task-head']!, /<h2>What changes in api<\/h2>/);
  assert.match(body(), /feat\/cap<\/code><span class="muted">→ main/);
  assert.match(body(), /cf-check ok"><i data-icon="check"><\/i>lint and test passed</);
  assert.match(body(), /class="cf-file on" data-action="push-file" data-repo="api" data-path="src\/a\.ts"[\s\S]*\+2<\/span><span class="cf-del">−1/);
  assert.match(body(), /gap"><span class="cf-no"><\/span><span class="cf-mark"><\/span><span class="cf-text">⋯ export function cap\(/);
  assert.match(body(), /del"><span class="cf-no">11<\/span><span class="cf-mark">−<\/span><span class="cf-text">was &lt;b&gt;</, 'a removed line by its old number, nothing of it run as markup');
  assert.match(body(), /add"><span class="cf-no">12<\/span><span class="cf-mark">\+<\/span><span class="cf-text">more</);
  assert.doesNotMatch(body(), /No newline/);
  view.actions['push-file']!(el({ repo: 'api', path: 'src/new.ts' }));
  await settle();
  assert.match(body(), /was src\/old\.ts[\s\S]*Only its name changes\./);
  view.actions['push-file']!(el({ repo: 'api', path: 'logo.png' }));
  await settle();
  assert.match(body(), /Not a text file/);
});

test('push page: a red check is said, and what several repos send is listed per repo', async () => {
  const two = { repos: [...context.repos, { name: 'web', branch: 'feat/cap', base: 'dev', files: 1, dir: '/web' }], changes: [...changes, { repo: 'web', path: 'x.vue', state: 'new', added: 3, removed: 0 }], checks: [{ repo: 'api', name: 'lint', ok: true }, { repo: 'web', name: 'test', ok: false }] };
  const { regions } = await taskScreen(asked(two), { patches, shell: { plural: (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}` } });
  assert.match(regions['task-head']!, /What changes in 2 repositories/);
  assert.match(regions['task-checkpoint']!, /cf-check err"><i data-icon="alert"><\/i>test red</);
  assert.match(regions['task-checkpoint']!, /<\/i>web<span class="muted small">→ dev<\/span><\/h3><button class="cf-file"/);
  assert.match(regions['task-form']!, /Push and open 2 PRs/);
});

test('push page: the PR goes as made until you change it, and only what you changed is sent', async () => {
  const { regions, view, calls } = await taskScreen(asked(), { patches });
  const form = () => regions['task-form']!;
  assert.match(form(), /data-input="pr-title" value="feat: cap"[\s\S]*Caps the bets\.<\/textarea>/);
  assert.match(form(), /data-option="push" /);
  await view.actions.answer!(el({ option: 'push' }));
  view.inputs['pr-title']!({ value: 'feat(api): cap' });
  view.inputs['pr-summary']!({ value: 'Caps the bets. ' });
  view.changes['pr-draft']!({ checked: true });
  view.changes['pr-comment']!({ checked: true });
  assert.match(form(), /value="feat\(api\): cap"[\s\S]*data-option="push-comment"/, 'your words stay when the form is drawn again');
  assert.doesNotMatch(form(), /data-option="push" /);
  await view.actions.answer!(el({ option: 'push-comment' }));
  assert.deepEqual(sent(calls), [
    ['answer', { taskId: 'T-1', checkpointId: 'confirm-push', option: 'push', at: 'now' }],
    ['answer', { taskId: 'T-1', checkpointId: 'confirm-push', option: 'push-comment', at: 'now', pr: { title: 'feat(api): cap', draft: true } }],
  ]);
});

test('push page: only drafts where only drafts may open; a pull request it fixes gets no form of a new one', async () => {
  const drafts = await taskScreen(asked({ pr: { ...context.pr, draftOnly: true } }, ['push', 'change', 'local']), { patches });
  assert.match(drafts.regions['task-form']!, /data-change="pr-draft" checked disabled/);
  assert.doesNotMatch(drafts.regions['task-form']!, /pr-comment/, 'no ticket to comment on');
  const { pr: _pr, ...fixes } = context;
  const pushed = await taskScreen({ ...asked(), checkpointContext: fixes, source: { kind: 'pr', url: 'u', repo: 'api', number: 4 } }, { patches });
  assert.match(pushed.regions['task-form']!, /Push the fixes to the pull request\?[\s\S]*Push to the pull request<\/button>/);
  assert.doesNotMatch(pushed.regions['task-form']!, /pr-title/);
});

test('push page: sent back, it asks what should change and sends your words', async () => {
  const box = { value: '  Cap it per operator ', focus() {} };
  const { regions, view, calls } = await taskScreen(asked(), { patches, shell: { $: (sel: string) => (sel === '#cp-feedback' ? box : sel === '#view' ? { innerHTML: '' } : null) } });
  view.actions['say-change']!(el({}));
  assert.match(regions['task-form']!, /<h2>Send back to the developer<\/h2>[\s\S]*id="cp-feedback"[\s\S]*data-option="change"/);
  assert.doesNotMatch(regions['task-form']!, /data-option="push/, 'nothing there pushes');
  await view.actions.answer!(el({ option: 'change' }));
  assert.deepEqual(sent(calls), [['answer', { taskId: 'T-1', checkpointId: 'confirm-push', option: 'change', feedback: 'Cap it per operator', at: 'now' }]]);
});

test('push page: with no room beside the work the form is under it, and the details keep their column', async () => {
  const { regions } = await taskScreen(asked(), { patches, overview: { taskWay: 'down' } });
  assert.equal(regions['task-form'], '');
  assert.match(regions['task-form-below']!, /Pull request/);
});
