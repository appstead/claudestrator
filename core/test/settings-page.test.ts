// Settings → Workspace (page/config.ts), run as the page runs it: where the project's tasks are, Open, and Move for
// tasks still in the workspace's `.orch`. The rest of the page draws from blanks here: only this section is read.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

const esc = (s: unknown): string => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Anything at all: called, read, iterated or printed, it is nothing. What the page reads that the test does not set. */
const blank: unknown = new Proxy(function () {}, {
  get: (_t, k) => (k === Symbol.toPrimitive ? () => '' : k === Symbol.iterator ? function* () {} : k === 'length' ? 0 : k === 'then' ? undefined : blank),
  apply: () => blank,
});
/** `o`, with a blank for what it lacks; not a promise (no `then`), so it can be awaited. */
const withBlanks = <T extends object>(o: T): T => new Proxy(o, { get: (t, k) => (k in t ? (t as Record<string | symbol, unknown>)[k] : k === 'then' ? undefined : blank) });

async function settingsPage({ state, desktop = false, answers = {}, policy }: { state: unknown; desktop?: boolean; policy?: object; answers?: Record<string, unknown> }) {
  const regions: Record<string, string> = {};
  const attempts: [string, unknown][] = [];
  const toasts: [string, string][] = [];
  let loads = 0;
  const views: Record<string, { enter(r: unknown): Promise<void>; load(): Promise<void>; actions: Record<string, (el: unknown) => unknown> }> = {};
  const settings = withBlanks({ root: '/ws', workspaceFolder: undefined, state, health: withBlanks({ checking: true }) });
  const config = withBlanks({ ok: Boolean(policy), ...(policy && { config: withBlanks({ policy: withBlanks(policy) }) }), errors: [], warnings: [], languages: [] });
  const known: Record<string, unknown> = {
    views,
    esc,
    icon: (name: string) => `<i data-icon="${name}"></i>`,
    plural: (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`,
    patch: (region: string, html: string) => ((regions[region] = html), true),
    call: async (method: string) => (method === 'settings' ? (loads++, settings) : method === 'config' ? config : withBlanks({})),
    attempt: async (method: string, params: unknown) => (attempts.push([method, params]), method in answers ? answers[method] : null),
    // As app.js has it.
    save: async ({ method, params }: { method: string; params: unknown }) => (await (known.attempt as (m: string, p: unknown) => Promise<unknown>)(method, params)) !== undefined,
    toast: (text: string, tone: string) => void toasts.push([text, tone]),
    loadOverview: async () => undefined,
    $: () => null,
    $$: () => [],
  };
  const CS = new Proxy(known, { get: (t, k: string) => (k in t ? t[k] : blank) });
  const window = { CS, __csHost: desktop ? 'desktop' : undefined };
  const script = fs.readFileSync(path.join(__dirname, '..', 'page', 'config.js'), 'utf8');
  vm.runInNewContext(script, { window, document: { body: {}, addEventListener() {} }, setTimeout, clearTimeout, console });
  await views.settings!.load();
  const workspace = (regions.settings ?? '').match(/<section class="card settings-card" id="sec-workspace">[\s\S]*?<\/section>/)?.[0] ?? '';
  return { html: regions.settings ?? '', workspace, attempts, toasts, view: views.settings!, loads: () => loads };
}

test('settings page: a project in the work directory says where its tasks are, with Open, and offers no Move', async () => {
  const { workspace, view, attempts } = await settingsPage({ state: { root: '/home/me/.claudestrator/projects/ws-0123456789ab', inOrch: false, legacy: null } });
  assert.match(workspace, /Tasks, their worktrees and logs <span class="muted">in the work directory, out of your repos<\/span>/);
  assert.match(workspace, /value="\/home\/me\/\.claudestrator\/projects\/ws-0123456789ab" readonly><button class="btn sm" data-action="reveal-state">/);
  assert.doesNotMatch(workspace, /move-state|\.orch/);
  await view.actions['reveal-state']!({});
  assert.deepEqual(attempts, [['revealState', undefined]]);
});

test("settings page: a project whose tasks are still in .orch says so, and Move takes them, then the page shows where", async () => {
  const { workspace, view, attempts, toasts, loads } = await settingsPage({ state: { root: '/ws/.orch', inOrch: true, legacy: { tasks: 3, worktrees: 1, snapshots: 0 } }, answers: { moveState: { moved: true, unrepaired: [], kept: [] } } });
  assert.match(workspace, /<div class="banner warn">[\s\S]*still in <code>\.orch\/<\/code> of the workspace[\s\S]*3 tasks and 1 worktree, which tests, linters and the editor see[\s\S]*data-action="move-state">Move<\/button>/);
  const before = loads();
  await view.actions['move-state']!({});
  assert.deepEqual(attempts, [['moveState', undefined]]);
  assert.deepEqual(toasts, [["Moved: this project's tasks are in the work directory now", 'ok']]);
  assert.equal(loads(), before + 1, 'Settings read again, with the new place');
});

test('settings page: Move said no to, or with a worktree git was not told of, says so', async () => {
  const no = await settingsPage({ state: { root: '/ws/.orch', inOrch: true, legacy: { tasks: 1, worktrees: 0, snapshots: 0 } }, answers: { moveState: { moved: false, unrepaired: [], kept: [] } } });
  assert.match(no.workspace, /1 task\. Move takes them/);

  // In the work directory, with what .orch still holds: a task that turned up there, a worktree kept, config versions.
  const left = await settingsPage({ state: { root: '/h/.claudestrator/projects/ws-1', inOrch: false, legacy: { tasks: 1, worktrees: 1, snapshots: 4 } } });
  assert.match(left.workspace, /in the work directory, out of your repos[\s\S]*<b><code>\.orch\/<\/code> of the workspace still holds this project's state\.<\/b> 1 task, 4 earlier versions of the config and 1 worktree, which tests[\s\S]*data-action="move-state"/);
  await no.view.actions['move-state']!({});
  assert.deepEqual(no.toasts, [], 'nothing moved, nothing said');

  const half = await settingsPage({ state: { root: '/ws/.orch', inOrch: true, legacy: { tasks: 1, worktrees: 1, snapshots: 0 } }, answers: { moveState: { moved: true, unrepaired: ['T-1/api: not a worktree'], kept: [] } } });
  await half.view.actions['move-state']!({});
  assert.deepEqual(half.toasts, [['Moved; git could not be told of T-1/api: not a worktree: run git worktree repair in it', 'warn']]);

  const kept = await settingsPage({ state: { root: '/ws/.orch', inOrch: true, legacy: { tasks: 2, worktrees: 0, snapshots: 0 } }, answers: { moveState: { moved: true, unrepaired: [], kept: ['PROJ-1 is in the work directory already'] } } });
  await kept.view.actions['move-state']!({});
  assert.deepEqual(kept.toasts, [['Moved; left in .orch: PROJ-1 is in the work directory already', 'warn']], 'what stayed is said, not passed over');
});

test('settings page: the desktop shows the same in its Claudestrator directory section; no folder, no field', async () => {
  const { workspace } = await settingsPage({ state: { root: '/home/me/.claudestrator/projects/d-0123456789ab', inOrch: false, legacy: null }, desktop: true });
  assert.match(workspace, /Claudestrator directory[\s\S]*data-action="reveal-state"/);
  const none = await settingsPage({ state: null });
  assert.doesNotMatch(none.workspace, /reveal-state/);
});

test('settings page: opening the sandbox without asking is a switch of its own, off until you turn it on, that says what it risks', async () => {
  const state = { root: '/ws/.orch', inOrch: false, legacy: null };
  const box = async (autoWiden: boolean): Promise<string> => (await settingsPage({ state, policy: { sandbox: true, autoWiden, network: [], writable: [], checkEnv: [] } })).html.match(/<label class="check-line"><input[^>]*data-path="policy\.autoWiden"[\s\S]*?<\/label>/)![0];
  assert.doesNotMatch(await box(false), / checked/);
  assert.match(await box(true), /data-change="set-bool" data-path="policy\.autoWiden" checked/);
  assert.match(await box(true), /can be sent your code/);
});
