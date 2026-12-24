// Settings → Workspace (page/config.ts), run as the page runs it: where the project's tasks are, Open, and Move for
// tasks still in the workspace's `.orch`. The rest of the page draws from blanks here: only this section is read.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import { DEFAULT_LOOK } from '../src/colors';

const esc = (s: unknown): string => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Anything at all: called, read, iterated or printed, it is nothing. What the page reads that the test does not set. */
const blank: unknown = new Proxy(function () {}, {
  get: (_t, k) => (k === Symbol.toPrimitive ? () => '' : k === Symbol.iterator ? function* () {} : k === 'length' ? 0 : k === 'then' ? undefined : blank),
  apply: () => blank,
});
/** `o`, with a blank for what it lacks; not a promise (no `then`), so it can be awaited. */
const withBlanks = <T extends object>(o: T): T => new Proxy(o, { get: (t, k) => (k in t ? (t as Record<string | symbol, unknown>)[k] : k === 'then' ? undefined : blank) });

async function settingsPage({ state, desktop = false, answers = {}, policy, limits, look = {} }: { state: unknown; limits?: object; desktop?: boolean; policy?: object; answers?: Record<string, unknown>; look?: object }) {
  const regions: Record<string, string> = {};
  const attempts: [string, unknown][] = [];
  const toasts: [string, string][] = [];
  let loads = 0;
  let overviews = 0;
  /** The colours the page was drawn in while a picker was open. */
  const drawn: unknown[] = [];
  const views: Record<string, { enter(r: unknown): Promise<void>; load(): Promise<void>; actions: Record<string, (el: unknown) => unknown>; changes: Record<string, (el: unknown) => unknown>; inputs: Record<string, (el: unknown) => unknown>; onConfig(): void }> = {};
  const settings = withBlanks({ root: '/ws', workspaceFolder: undefined, state, health: withBlanks({ checking: true }), ...DEFAULT_LOOK, ...look });
  const config = withBlanks({ ok: Boolean(policy), ...(policy && { config: withBlanks({ policy: withBlanks(policy), ...(limits && { limits: { parallelTasks: undefined, ...limits } }) }) }), errors: [], warnings: [], languages: [] });
  const known: Record<string, unknown> = {
    views,
    esc,
    icon: (name: string) => `<i data-icon="${name}"></i>`,
    tilde: (dir: string) => dir,
    plural: (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`,
    patch: (region: string, html: string) => ((regions[region] = html), true),
    call: async (method: string) => (method === 'settings' ? (loads++, settings) : method === 'config' ? config : withBlanks({})),
    attempt: async (method: string, params: unknown) => (attempts.push([method, params]), method in answers ? answers[method] : null),
    // As app.js has it.
    save: async ({ method, params }: { method: string; params: unknown }) => (await (known.attempt as (m: string, p: unknown) => Promise<unknown>)(method, params)) !== undefined,
    toast: (text: string, tone: string) => void toasts.push([text, tone]),
    loadOverview: async () => void overviews++,
    S: withBlanks({ overview: settings }),
    LOOK: DEFAULT_LOOK,
    PALETTE_BUTTONS: { midnight: '#57ff97' },
    // As app.js reads what is typed (palette.test.ts has it whole).
    hexOf: (text: string) => (/^#[0-9a-f]{6}$/i.test(text) ? text.toLowerCase() : text === '20, 60, 160' ? '#143ca0' : null),
    setColors: (l: object) => void drawn.push({ ...l }),
    setButtons: (hex: string) => void drawn.push(hex),
    $: () => null,
    $$: () => [],
  };
  const CS = new Proxy(known, { get: (t, k: string) => (k in t ? t[k] : blank) });
  const window = { CS, __csHost: desktop ? 'desktop' : undefined };
  const script = fs.readFileSync(path.join(__dirname, '..', 'page', 'config.js'), 'utf8');
  vm.runInNewContext(script, { window, document: { body: {}, addEventListener() {} }, setTimeout, clearTimeout, console });
  await views.settings!.load();
  const workspace = (regions.settings ?? '').match(/<section class="st-section" id="sec-workspace">[\s\S]*?<\/section>/)?.[0] ?? '';
  return { html: regions.settings ?? '', workspace, attempts, toasts, view: views.settings!, loads: () => loads, overviews: () => overviews, drawn };
}

test('settings page: a project in the work directory says where its tasks are, with Open, and offers no Move', async () => {
  const { workspace, view, attempts } = await settingsPage({ state: { root: '/home/me/.claudestrator/projects/ws-0123456789ab', inOrch: false, legacy: null } });
  assert.match(workspace, /<b>Tasks, worktrees and logs<\/b><span>In the work directory, outside your repositories: <code>\/home\/me\/\.claudestrator\/projects\/ws-0123456789ab<\/code>/);
  assert.match(workspace, /data-action="reveal-state">Open</);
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
  assert.match(left.workspace, /In the work directory, outside your repositories[\s\S]*<b><code>\.orch\/<\/code> of the workspace still holds this project's state\.<\/b> 1 task, 4 earlier versions of the config and 1 worktree, which tests[\s\S]*data-action="move-state"/);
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
  const box = async (autoWiden: boolean): Promise<string> => (await settingsPage({ state, policy: { sandbox: true, autoWiden, network: [], writable: [], checkEnv: [] } })).html.match(/<b>Widen it for a task without asking<\/b>[\s\S]*?<\/label>/)![0];
  assert.doesNotMatch(await box(false), / checked/);
  assert.match(await box(true), /data-change="set-bool" data-path="policy\.autoWiden" checked/);
  assert.match(await box(true), /can be sent your code/);
});

const IN_WORKDIR = { root: '/h/ws-1', inOrch: false, legacy: null };
const appearance = (html: string) => /<section class="st-section" id="sec-look">[\s\S]*?<\/section>/.exec(html)![0];
const typed = (html: string) => [...html.matchAll(/class="input mono" aria-label="[^"]*" data-change="set-color" data-key="(\w+)" value="([^"]*)"/g)].map((m) => m.slice(1));

test('settings page: Look has the palettes, a colour of your own for the page and one for the buttons, as RGB', async () => {
  const plum = appearance((await settingsPage({ state: IN_WORKDIR })).html);
  assert.deepEqual([...plum.matchAll(/<option value="(\w+)" (selected)?/g)].map((m) => [m[1], m[2]]), [['plum', 'selected'], ...['midnight', 'graphite', 'slate', 'warm', 'custom', 'editor'].map((c) => [c, undefined])]);
  assert.deepEqual(typed(plum), [['buttonColor', '']], "a palette has no colour to pick; the buttons are the palette's");
  assert.doesNotMatch(plum, /reset-color/, 'the defaults have nothing to reset');
  assert.match(plum, /High contrast always comes from your editor\./);

  const own = appearance((await settingsPage({ state: IN_WORKDIR, look: { colors: 'custom', buttonColor: '#57ff97' } })).html);
  assert.deepEqual(typed(own), [['themeColor', '73, 98, 156'], ['buttonColor', '87, 255, 151']]);
  assert.match(own, /<input type="color"[^>]*data-key="themeColor" value="#49629c">/);
  assert.match(own, /data-action="reset-color" data-key="buttonColor"/);

  const midnight = appearance((await settingsPage({ state: IN_WORKDIR, look: { colors: 'midnight' } })).html);
  assert.match(midnight, /<input type="color"[^>]*data-key="buttonColor" value="#57ff97">/, "the picker opens at the palette's");

  const desktop = appearance((await settingsPage({ state: IN_WORKDIR, desktop: true })).html);
  assert.doesNotMatch(desktop, /value="editor"/, 'the desktop app has no editor to follow');
  assert.match(desktop, /High contrast always comes from your system\./);
});

test('settings page: dark or light is picked by its picture; the editor decides when its own colours are on', async () => {
  const themes = (html: string) => [...appearance(html).matchAll(/aria-checked="(\w+)" data-action="pick-theme" data-value="(\w+)" (disabled)?/g)].map((m) => [m[2], m[1] === 'true', Boolean(m[3])]);
  const { html, view, attempts, loads, overviews } = await settingsPage({ state: IN_WORKDIR, look: { theme: 'dark' } });
  assert.deepEqual(themes(html), [['auto', false, false], ['system', false, false], ['dark', true, false], ['light', false, false]]);
  const before = [loads(), overviews()];
  await view.actions['pick-theme']!({ dataset: { value: 'light' } });
  assert.deepEqual(JSON.parse(JSON.stringify(attempts)), [['updateSetting', { key: 'theme', value: 'light' }]]);
  assert.deepEqual([loads(), overviews()], [before[0]! + 1, before[1]! + 1], 'drawn at once');

  const editor = await settingsPage({ state: IN_WORKDIR, look: { theme: 'dark', colors: 'editor' } });
  assert.deepEqual(themes(editor.html), [['auto', true, false], ['system', false, true], ['dark', false, true], ['light', false, true]]);
  const desktop = await settingsPage({ state: IN_WORKDIR, desktop: true });
  assert.deepEqual(themes(desktop.html).map(([v]) => v), ['auto', 'dark', 'light'], "the system's is the app's own");
});

test('settings page: a limit is one of the usual numbers, the one set now, or one you type; no limit where there can be none', async () => {
  const limits = { reviewRounds: 7, gateAttempts: 3, budgetUsd: 0 };
  const { html, view, attempts } = await settingsPage({ state: IN_WORKDIR, policy: { network: [], writable: [], checkEnv: [] }, limits });
  const options = (key: string) => {
    const select = new RegExp(`<select[^>]*data-path="limits\\.${key}">([\\s\\S]*?)</select>`).exec(html)![1]!;
    return [...select.matchAll(/<option value="(\w*)" (selected)?/g)].map((m) => `${m[1]}${m[2] ? '*' : ''}`);
  };
  assert.deepEqual(options('reviewRounds'), ['0', '1', '2', '3', '4', '5', '7*', '__other']);
  assert.deepEqual(options('budgetUsd'), ['0*', '5', '10', '25', '50', '100', '__other']);
  assert.deepEqual(options('parallelTasks'), ['*', '1', '2', '3', '4', '6', '8', '__other']);
  const set = (path: string, value: string) => view.changes['set-limit']!({ value, dataset: { path } });
  await set('limits.reviewRounds', '4');
  await set('limits.parallelTasks', '');
  assert.deepEqual(JSON.parse(JSON.stringify(attempts)), [['setValue', { keyPath: ['limits', 'reviewRounds'], value: 4 }], ['setValue', { keyPath: ['limits', 'parallelTasks'] }]]);
});

test('settings page: a colour typed or picked is saved as hex; emptied, the buttons go back to the palette; what is no colour is not saved', async () => {
  const { view, attempts, toasts } = await settingsPage({ state: IN_WORKDIR });
  const set = (key: string, value: string) => view.changes['set-color']!({ value, dataset: { key } });
  await set('themeColor', '20, 60, 160');
  await set('buttonColor', '#FFD24D');
  await set('buttonColor', ' ');
  assert.deepEqual(JSON.parse(JSON.stringify(attempts)), [['updateSetting', { key: 'themeColor', value: '#143ca0' }], ['updateSetting', { key: 'buttonColor', value: '#ffd24d' }], ['updateSetting', { key: 'buttonColor', value: '' }]]);
  attempts.length = 0;
  await set('buttonColor', 'blue');
  await set('themeColor', '');
  assert.deepEqual(attempts, [], 'the page is always made of some colour');
  assert.deepEqual(toasts.map(([text, tone]) => [text.slice(0, 12), tone]), [['Not a colour', 'warn'], ['Not a colour', 'warn']]);
  for (const key of ['themeColor', 'buttonColor']) await view.actions['reset-color']!({ dataset: { key } });
  assert.deepEqual(JSON.parse(JSON.stringify(attempts)), [['updateSetting', { key: 'themeColor', value: '#49629c' }], ['updateSetting', { key: 'buttonColor', value: '' }]]);
});

test('settings page: a palette picked brings its own buttons; one made of your colour keeps yours', async () => {
  const picked = async (value: string, buttonColor: string) => {
    const { view, attempts } = await settingsPage({ state: IN_WORKDIR, look: { colors: 'custom', buttonColor } });
    await view.changes['pick-colors']!({ value });
    return (JSON.parse(JSON.stringify(attempts)) as [string, { key: string; value: string }][]).map(([, p]) => [p.key, p.value]);
  };
  assert.deepEqual(await picked('plum', '#57ff97'), [['colors', 'plum'], ['buttonColor', '']]);
  assert.deepEqual(await picked('midnight', ''), [['colors', 'midnight']]);
  assert.deepEqual(await picked('custom', '#57ff97'), [['colors', 'custom']]);
});

test('settings page: while a picker is open the page shows the colour and saves nothing', async () => {
  const { view, attempts, drawn } = await settingsPage({ state: IN_WORKDIR });
  view.inputs['try-color']!({ value: '#ff0000', dataset: { key: 'themeColor' } });
  view.inputs['try-color']!({ value: '#00ff00', dataset: { key: 'buttonColor' } });
  assert.deepEqual(JSON.parse(JSON.stringify(drawn)), [{ colors: 'custom', themeColor: '#ff0000' }, '#00ff00']);
  assert.deepEqual(attempts, []);
});

test('settings page: a setting changed elsewhere is read again, with the overview the colours come with', async () => {
  const { view, loads, overviews } = await settingsPage({ state: IN_WORKDIR });
  const before = [loads(), overviews()];
  view.onConfig();
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual([loads(), overviews()], [before[0]! + 1, before[1]! + 1]);
});
