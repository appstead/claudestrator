// Plugins: libraries listed in a config, turned off and on again (core/library.ts), and the Plugins page that shows
// them (page/config.ts), run as the page runs it.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vm from 'vm';

import * as config from '../src/config';
import * as libraries from '../src/library';
import { validateConfigLayer, validateLibraryLayer } from '../src/protocol';
import type { LibraryView, PluginCatalogView, PluginDetailsView, PluginRunView, PluginUpdates, ReviewStart } from '../src/wire';

const tmp = (prefix: string): string => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
process.env.HOME = tmp('cs-plug-home-');

function passed<T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> {
  assert.ok(r.ok, JSON.stringify(r));
  return r as Extract<T, { ok: true }>;
}

/** A workspace with a plugin in `plugins/review` of it, listed in its config. */
function project(extra = ''): { ws: string; lib: string } {
  const ws = tmp('cs-plug-');
  const lib = path.join(ws, 'plugins', 'review');
  fs.mkdirSync(path.join(ws, '.claudestrator'), { recursive: true });
  fs.mkdirSync(lib, { recursive: true });
  fs.writeFileSync(path.join(lib, 'library.yaml'), "agents:\n  pr-reviewer: { extends: reviewer, description: Reviews a PR. }\nscenarios:\n  pr-check:\n    label: PR check\n    agents: [pr-reviewer]\n");
  fs.writeFileSync(config.projectConfigFile(ws), `libraries: [../plugins/review] # the team's\n${extra}`);
  return { ws, lib: path.join(lib, 'library.yaml') };
}

test('plugins: a library entry is a path, or a path with enabled; anything else is refused', () => {
  assert.deepEqual(validateConfigLayer({ libraries: ['./a', { path: './b', enabled: false }, { path: './c' }] }), []);
  assert.notDeepEqual(validateConfigLayer({ libraries: [{ enabled: false }] }), []);
  assert.notDeepEqual(validateConfigLayer({ libraries: [{ path: './b', enabled: 'no' }] }), []);
});

test('plugins: one turned off stays listed and loads nothing; turned on again, the config is as it was', async () => {
  const { ws, lib } = project();
  const before = fs.readFileSync(config.projectConfigFile(ws), 'utf8');
  assert.ok(passed(await config.loadConfig({ workspace: ws })).config.agents['pr-reviewer']);

  await libraries.setLibraryEnabled({ workspace: ws, file: lib, scope: 'project', enabled: false });
  const off = passed(await config.loadConfig({ workspace: ws })).config;
  assert.equal(off.agents['pr-reviewer'], undefined);
  assert.equal(off.custom['pr-check'], undefined);
  const listed = await libraries.listLibraries({ workspace: ws });
  assert.deepEqual(listed.map((l) => [l.label, l.enabled, l.agents, l.scenarios]), [['review', false, ['pr-reviewer'], ['pr-check']]]);
  assert.match(fs.readFileSync(config.projectConfigFile(ws), 'utf8'), /path: \.\.\/plugins\/review/);

  await libraries.setLibraryEnabled({ workspace: ws, file: lib, scope: 'project', enabled: true });
  assert.ok(passed(await config.loadConfig({ workspace: ws })).config.agents['pr-reviewer']);
  assert.match(before, /^libraries: \[\.\.\/plugins\/review\] # the team's\n$/);
  assert.match(fs.readFileSync(config.projectConfigFile(ws), 'utf8'), /^libraries: \[ ?\.\.\/plugins\/review ?\] # the team's\n$/, 'back to the path alone, and the comment on the list stays');
});

test("plugins: one the project's own scenario needs is not turned off, and says why", async () => {
  const { ws, lib } = project('scenarios:\n  mine:\n    label: Mine\n    agents: [pr-reviewer]\n');
  const before = fs.readFileSync(config.projectConfigFile(ws), 'utf8');
  await assert.rejects(() => libraries.setLibraryEnabled({ workspace: ws, file: lib, scope: 'project', enabled: false }), /pr-reviewer/);
  assert.equal(fs.readFileSync(config.projectConfigFile(ws), 'utf8'), before);
});

test('plugins: one turned off can be removed, and nothing moves into it', async () => {
  const { ws, lib } = project('agents:\n  mine: { extends: reviewer, description: Mine. }\n');
  await libraries.setLibraryEnabled({ workspace: ws, file: lib, scope: 'project', enabled: false });
  await assert.rejects(() => libraries.moveToLibrary({ workspace: ws, library: lib, agents: ['mine'] }), /turned off/);
  await libraries.removeLibrary({ workspace: ws, file: lib, scope: 'project' });
  assert.deepEqual(await libraries.listLibraries({ workspace: ws }), []);
  await assert.rejects(() => libraries.setLibraryEnabled({ workspace: ws, file: lib, scope: 'project', enabled: true }), /not listed/);
});

test("plugins: a broken manifest is that library's error, never a plugin the rail and the page build on", async () => {
  const { ws, lib } = project();
  const backend = 'backend: { script: dist/cli.js }';
  for (const plugin of [`{ name: x, requires: [plugin-pages], ${backend}, pages: oops }`, `{ name: x, settings: [{ path: agents.a.model, label: M, type: '"><b>inj</b>' }] }`, `{ name: x, requires: [plugin-pages], backend: { script: dist/cli.js, args: serve }, pages: [{ id: p, title: P }] }`]) {
    fs.writeFileSync(lib, `plugin: ${plugin}\n`);
    const [listed] = await libraries.listLibraries({ workspace: ws });
    assert.equal(listed!.plugin, undefined, plugin);
    assert.ok(listed!.error, plugin);
  }
  // One made for a newer build: its name and what it needs, nothing it says beside.
  fs.writeFileSync(lib, 'plugin: { name: future, requires: [time-travel], pages: oops }\n');
  const [newer] = await libraries.listLibraries({ workspace: ws });
  assert.deepEqual(newer!.plugin, { name: 'future', requires: ['time-travel'], missing: ['time-travel'], triggers: [], pages: [], settings: [] });
});

// ---------- the page ----------

const esc = (s: unknown): string => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** Anything at all: called, read, iterated or printed, it is nothing. What the page reads that the test does not set. */
const blank: unknown = new Proxy(function () {}, {
  get: (_t, k) => (k === Symbol.toPrimitive ? () => '' : k === Symbol.iterator ? function* () {} : k === 'length' ? 0 : k === 'then' ? undefined : blank),
  apply: () => blank,
});

interface PageView {
  enter(r: unknown): Promise<void>;
  load(): Promise<void>;
  changes: Record<string, (el: unknown) => Promise<void>>;
  actions: Record<string, (el: unknown) => unknown>;
  inputs: Record<string, (el: unknown) => void>;
  loadRuns(): Promise<void>;
  leave(): void;
  timer: unknown;
  loadCatalog(): Promise<void>;
  openPopup(name: string): Promise<void>;
  popup: unknown;
  busy: string | null;
  url: string;
}

/**
 * `refused`: the computer answers the page's request with an error (the page's `attempt` then gives undefined).
 * `open`: the plugins opened by hand, by file; by default every one, to read what an open row shows.
 */
/** A <dialog> as the page uses it: opened and closed, with what it holds. */
interface FakeDialog {
  className: string;
  innerHTML: string;
  open: boolean;
  listeners: Record<string, (e: { target: unknown }) => void>;
  setAttribute(): void;
  addEventListener(type: string, fn: (e: { target: unknown }) => void): void;
  showModal(): void;
  close(): void;
}

async function pluginsPage({ libs, refused = false, open, runs = [], prScenarios = [], reviews = [], updates = {}, catalog = null, details = null, url = '', phone = false }: { libs: LibraryView[]; refused?: boolean; open?: Record<string, boolean>; runs?: PluginRunView[]; prScenarios?: string[]; reviews?: ReviewStart[]; updates?: PluginUpdates; catalog?: PluginCatalogView | null; details?: PluginDetailsView | null; url?: string; phone?: boolean }) {
  const S = { ui: { pluginsOpen: open ?? Object.fromEntries(libs.map((l) => [l.file, true])) } };
  const regions: Record<string, string> = {};
  const attempts: [string, unknown][] = [];
  const calls: [string, unknown][] = [];
  const views: Record<string, PageView> = {};
  const data = {
    ok: true,
    root: '/ws',
    libraries: libs,
    prScenarios,
    agents: [{ name: 'pr-reviewer', output: 'verdict', description: 'Reviews a PR.' }],
    config: { custom: { 'pr-check': { id: 'pr-check', label: 'PR check', description: 'One reviewer' } } },
  };
  const known: Record<string, unknown> = {
    views,
    esc,
    icon: (name: string) => `<i data-icon="${name}"></i>`,
    plural: (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`,
    OUTPUT_INFO: { verdict: { label: 'review' } },
    patch: (region: string, html: string) => ((regions[region] = html), true),
    call: async (method: string, params: unknown) => (calls.push([method, params]), method === 'config' ? data : method === 'pluginRuns' ? runs : method === 'pluginRunLog' ? { text: 'round 2: fixer fixing\n', next: 22, reset: false } : method === 'pluginUpdates' ? updates : method === 'pluginCatalog' ? catalog : method === 'pluginDetails' ? details : blank),
    attempt: async (method: string, params: unknown) => (attempts.push([method, params]), refused ? undefined : method === 'startReviews' ? reviews : method === 'pluginCatalog' ? catalog : method === 'pluginDetails' ? details : method === 'installPlugin' ? { added: 'githor' } : method === 'updatePlugin' ? { updated: true } : { changed: true }),
    // As app.js has them.
    save: async ({ method, params }: { method: string; params: unknown }) => (await (known.attempt as (m: string, p: unknown) => Promise<unknown>)(method, params)) !== undefined,
    errorsHtml: (errors: string[]) => `<div class="banner error">${errors.join('; ')}</div>`,
    ALL_EFFORTS: ['low', 'medium', 'high', 'xhigh', 'max'],
    EFFORT_LABEL: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max' },
    EFFORT_HINT: { low: 'fastest, cheapest', medium: 'balanced', high: 'thorough', xhigh: 'very thorough', max: 'deepest, slowest' },
    toast: () => undefined,
    loadOverview: async () => undefined,
    phoneMay: (method: string) => !phone || ['pluginRuns', 'pluginUpdates'].includes(method),
    md: (text: string, images: string[] = []) => `<md images="${images.length}">${esc(text)}</md>`,
    S,
    persist: () => undefined,
    $: (sel: string) => (sel === '#view' ? {} : sel === '#plugin-url' ? { value: url } : null),
    $$: () => [],
  };
  const CS = new Proxy(known, { get: (t, k: string) => (k in t ? t[k] : blank) });
  const script = fs.readFileSync(path.join(__dirname, '..', 'page', 'plugins.js'), 'utf8');
  let dialog: FakeDialog | null = null;
  const document = {
    body: { appendChild: (d: FakeDialog) => (dialog = d) },
    addEventListener() {},
    querySelector: (sel: string) => (sel === 'dialog.plugin-dialog' ? dialog : null),
    createElement: (): FakeDialog => ({
      className: '',
      innerHTML: '',
      open: false,
      listeners: {},
      setAttribute() {},
      addEventListener(type, fn) {
        this.listeners[type] = fn;
      },
      showModal() {
        this.open = true;
      },
      close() {
        this.open = false;
        this.listeners.close?.({ target: this });
      },
    }),
  };
  vm.runInNewContext(script, { window: { CS }, document, setTimeout, clearTimeout, console, Intl, Date, Number });
  await views.plugins!.load();
  return { html: () => regions.plugins ?? '', runsHtml: (region = 'plugin-runs') => regions[region] ?? '', attempts, calls, view: views.plugins!, S, dialog: () => dialog };
}

const LIB: LibraryView = { file: '/ws/plugins/review/library.yaml', label: 'review', scope: 'project', entry: '../plugins/review', enabled: true, exists: true, agents: ['pr-reviewer'], scenarios: ['pr-check'] };

test('plugins page: each plugin with its switch, where it is listed, its agents and scenarios, and Remove', async () => {
  const { html } = await pluginsPage({ libs: [LIB] });
  assert.match(html(), /data-action="plugins-tab" data-tab="browse">.*Add plugin…/);
  assert.match(html(), /data-tab="tools" role="tab" aria-selected="false">.*Tools<span class="count">0<\/span>/, 'no tools: the Scenarios tab shows');
  assert.match(html(), /data-tab="scenarios" role="tab" aria-selected="true">.*Scenarios<span class="count">1<\/span>[\s\S]*<ul class="plugin-tiles"><li class="plugin-tile {2}open" data-file="\/ws\/plugins\/review\/library\.yaml">/);
  assert.match(html(), /data-change="plugin-enabled" data-file="\/ws\/plugins\/review\/library\.yaml" data-kind="project" aria-label="review on" checked>/);
  assert.match(html(), /this project<\/span>/);
  assert.match(html(), /data-name="agents" class="mono">pr-reviewer<\/a><span class="chip small">review<\/span><span class="muted small">Reviews a PR\.<\/span>/);
  assert.match(html(), /data-action="sc-view-diagram" data-id="pr-check">PR check<\/a><span class="muted small">One reviewer<\/span>/);
  assert.match(html(), /data-action="lib-remove" data-file="\/ws\/plugins\/review\/library\.yaml" data-kind="project" title="Remove from the list" aria-label="Remove review">/);
});

test('plugins page: one turned off, one missing and one that does not parse each say so; none at all says how to add one', async () => {
  const { html } = await pluginsPage({ libs: [{ ...LIB, enabled: false }, { ...LIB, label: 'gone', exists: false }, { ...LIB, label: 'bad', error: 'bad indentation' }] });
  assert.match(html(), /plugin-tile off open[\s\S]*<span class="chip small">off<\/span>[\s\S]*Off: listed, and none of its agents or scenarios load\./);
  assert.match(html(), /<span class="chip small warn"><i data-icon="alert"><\/i>not found<\/span>/, 'said on its row, folded or not');
  assert.match(html(), /<span class="chip small warn"><i data-icon="alert"><\/i>does not load<\/span>/);
  assert.match(html(), /<span class="mono">pr-check<\/span>/, "a scenario of one turned off has no diagram to open");
  assert.match(html(), /Not found at \/ws\/plugins\/review\/library\.yaml/);
  assert.match(html(), /bad indentation/);
  assert.match((await pluginsPage({ libs: [] })).html(), /data-tab="browse" role="tab" aria-selected="true"[\s\S]*Reading the catalog…/, 'none at all: Browse, to install one');
});

test('plugins page: a plugin is one tile, its name, what it holds and its description; opened, its agents and scenarios', async () => {
  const lib = { ...LIB, plugin: { name: 'review', description: 'Reviews pull requests', requires: [], missing: [], triggers: [], settings: [], pages: [] } };
  const { html, view, S } = await pluginsPage({ libs: [lib], open: {} });
  assert.match(html(), /data-action="plugin-fold" data-file="\/ws\/plugins\/review\/library\.yaml" aria-expanded="false"/);
  assert.match(html(), /data-tab="tools" role="tab" aria-selected="true"[\s\S]*<span class="plugin-name">review<\/span>[\s\S]*<div class="plugin-meta"><span class="muted small">1 agent · 1 scenario<\/span>/, 'one with a manifest is a tool');
  assert.match(html(), /Scenarios<span class="count">0<\/span>/);
  assert.match(html(), /<p class="muted small plugin-desc" title="Reviews pull requests">Reviews pull requests<\/p>/);
  assert.doesNotMatch(html(), /pr-reviewer|plugin-more/, 'folded: no agents or scenarios');

  view.actions['plugin-fold']!({ dataset: { file: LIB.file } });
  assert.equal(S.ui.pluginsOpen[LIB.file], true, 'remembered');
  assert.match(html(), /aria-expanded="true"[\s\S]*<div class="plugin-more">[\s\S]*pr-reviewer[\s\S]*PR check/);
  view.actions['plugin-fold']!({ dataset: { file: LIB.file } });
  assert.doesNotMatch(html(), /plugin-more/);
});

const RUN: PluginRunView = { id: 'prowl-o-r-7', plugin: 'prowl', pr: 7, url: 'https://github.com/o/r/pull/7', title: 'Add two', repo: 'o/r', repoRoot: '/ws/r', scenario: 'review-fix', startedAt: new Date().toISOString(), state: 'running', log: true, round: 2, last: 'round 2: fixer fixing' };

test('plugins page: the reviews of plugins not listed, each with its log, Stop while it runs, Run again and Dismiss after', async () => {
  const { runsHtml, view, calls } = await pluginsPage({ libs: [LIB], runs: [RUN, { ...RUN, id: 'ccpr-o-r-8', plugin: 'ccpr', pr: 8, state: 'stopped', round: null, last: '' }] });
  await view.loadRuns();
  assert.match(runsHtml(), /Other running reviews/);
  assert.match(runsHtml(), /<li class="plugin-run " data-id="prowl-o-r-7">[\s\S]*<span class="spinner xs"><\/span>running[\s\S]*data-url="https:\/\/github\.com\/o\/r\/pull\/7"[^>]*>o\/r#7<\/a>[\s\S]*review-fix · round 2[\s\S]*data-action="run-stop" data-id="prowl-o-r-7"/);
  assert.match(runsHtml(), /data-id="ccpr-o-r-8">[\s\S]*>stopped<[\s\S]*data-action="run-again" data-id="ccpr-o-r-8"[\s\S]*data-action="run-dismiss" data-id="ccpr-o-r-8"/);
  assert.doesNotMatch(runsHtml(), /plugin-run-log/, 'no log until you ask for one');

  view.actions['run-watch']!({ dataset: { id: 'prowl-o-r-7' } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  await view.loadRuns();
  assert.deepEqual(JSON.parse(JSON.stringify(calls.filter(([m]) => m === 'pluginRunLog'))), [['pluginRunLog', { id: 'prowl-o-r-7', from: null }], ['pluginRunLog', { id: 'prowl-o-r-7', from: 22 }]]);
  assert.match(runsHtml(), /aria-pressed="true">[\s\S]*Hide log[\s\S]*<pre class="log plugin-run-log"/);
  const terminal = await pluginsPage({ libs: [], runs: [{ ...RUN, log: false }] });
  await terminal.view.loadRuns();
  assert.match(terminal.runsHtml(), /in a terminal<\/span>[\s\S]*run-stop/);
  assert.doesNotMatch(terminal.runsHtml(), /run-watch/);
  assert.equal(await pluginsPage({ libs: [], runs: [] }).then(async (p) => (await p.view.loadRuns(), p.runsHtml())), '', 'no card with nothing in it');
});

test("plugins page: a tool's own reviews run in its tile, with their log; the others go below", async () => {
  const tool = { ...LIB, file: '/ws/prowl.yaml', label: 'prowl', plugin: { name: 'prowl', requires: [], missing: [], triggers: [], settings: [], pages: [] } };
  const { html, runsHtml, view } = await pluginsPage({ libs: [LIB, tool], runs: [RUN, { ...RUN, id: 'ccpr-o-r-8', plugin: 'ccpr', pr: 8 }] });
  await view.loadRuns();
  assert.match(html(), /data-tab="tools" role="tab" aria-selected="true"[\s\S]*data-file="\/ws\/prowl\.yaml"[\s\S]*<div data-region="plugin-runs-prowl"><\/div>[\s\S]*<div data-region="plugin-runs"><\/div>/, 'tools first, with their runs');
  assert.doesNotMatch(html(), /data-file="\/ws\/plugins\/review\/library\.yaml"/, 'the libraries are on their own tab');
  assert.match(runsHtml('plugin-runs-prowl'), /Running reviews[\s\S]*data-id="prowl-o-r-7"/);
  assert.doesNotMatch(runsHtml('plugin-runs-prowl'), /ccpr-o-r-8/);
  assert.match(runsHtml(), /Other running reviews[\s\S]*data-id="ccpr-o-r-8"/);
  assert.doesNotMatch(runsHtml(), /prowl-o-r-7/);

  view.actions['run-watch']!({ dataset: { id: 'prowl-o-r-7' } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.match(runsHtml('plugin-runs-prowl'), /<pre class="log plugin-run-log"/, 'the log opens in the tile of its run');
  assert.doesNotMatch(runsHtml(), /plugin-run-log/);

  const idle = await pluginsPage({ libs: [tool], runs: [], open: {} });
  await idle.view.loadRuns();
  assert.equal(idle.runsHtml('plugin-runs-prowl'), '', 'folded, with nothing running: nothing');
  idle.view.actions['plugin-fold']!({ dataset: { file: tool.file } });
  assert.match(idle.runsHtml('plugin-runs-prowl'), /No review of its own runs now/);
});

test("plugins page: a plugin's review starts on the links pasted, with the scenario its trigger names; what did not start stays to mend", async () => {
  const lib = { ...LIB, scenarios: ['pr-look', 'pr-check', 'other'], plugin: { name: 'review', requires: [], missing: [], triggers: [{ on: 'pr-created' as const, scenario: 'pr-check' }], settings: [], pages: [] } };
  const good = 'https://github.com/o/r/pull/7';
  const bad = 'https://github.com/o/x/pull/1';
  const { html, view, attempts } = await pluginsPage({ libs: [lib], prScenarios: ['pr-look', 'pr-check'], reviews: [{ link: good, ref: 'o/r#7', started: { taskId: 'r-7', created: true } }, { link: bad, ref: 'o/x#1', error: 'no <repo> here' }] });
  assert.match(html(), /Review pull requests[\s\S]*<option value="pr-look" >pr-look<\/option><option value="pr-check" selected>PR check<\/option><\/select>/);
  const on = { dataset: { file: LIB.file } };
  await view.actions['plugin-review']!(on);
  assert.equal(attempts.length, 0, 'nothing pasted, nothing started');

  view.inputs['plugin-links']!({ ...on, value: `${good}\n${bad}` });
  await view.changes['plugin-review-once']!({ ...on, checked: true });
  await view.actions['plugin-review']!(on);
  assert.deepEqual(JSON.parse(JSON.stringify(attempts)), [['startReviews', { text: `${good}\n${bad}`, scenario: 'pr-check', once: true }]]);
  assert.match(html(), /o\/r#7<\/span>: started, <a data-action="open-task" data-id="r-7">r-7<\/a>/);
  assert.match(html(), /o\/x#1<\/span>: no &lt;repo&gt; here/);
  assert.match(html(), new RegExp(`<textarea [^>]*>${bad}</textarea>`));

  assert.doesNotMatch((await pluginsPage({ libs: [lib] })).html(), /plugin-review/, 'no scenario of it takes a pull request');
  assert.doesNotMatch((await pluginsPage({ libs: [{ ...lib, enabled: false }], prScenarios: ['pr-check'] })).html(), /plugin-review/, 'turned off');
});

test('plugins page: the switch turns a plugin off; one the computer would not turn off goes back as it was', async () => {
  const { view, attempts } = await pluginsPage({ libs: [LIB] });
  const row = { querySelector: () => ({ textContent: 'review' }) };
  const el = { checked: false, dataset: { file: LIB.file, kind: 'project' }, closest: () => row };
  await view.changes['plugin-enabled']!(el);
  // Made in the page's own context: compared as data.
  assert.deepEqual(JSON.parse(JSON.stringify(attempts)), [['setLibraryEnabled', { file: LIB.file, scope: 'project', enabled: false }]]);

  const refused = await pluginsPage({ libs: [LIB], refused: true });
  const el2 = { checked: false, dataset: { file: LIB.file, kind: 'project' }, closest: () => row };
  await refused.view.changes['plugin-enabled']!(el2);
  assert.equal(el2.checked, true);
});

// ---------- the manifest ----------

/** A plugin's library.yaml: its agents, a scenario of its own, and `plugin` with what is given. */
const pluginYaml = (plugin: string): string =>
  `plugin:\n${plugin}agents:\n  pr-reviewer: { extends: reviewer, description: Reviews a PR., model: sonnet }\nscenarios:\n  pr-check:\n    label: PR check\n    agents:\n      - loop: { rounds: 2, fix: [blocker], steps: [developer, pr-reviewer] }\n`;
const MANIFEST = "  name: prowl\n  version: 1.4.0\n  requires: [pr-fix, loop-until]\n  triggers:\n    - { on: pr-created, scenario: pr-check }\n  settings:\n    - { label: Rounds, path: scenarios.pr-check.agents.0.loop.rounds, type: number }\n    - { label: Fix severities, path: scenarios.pr-check.agents.0.loop.fix, type: severities }\n    - { label: Reviewer model, path: agents.pr-reviewer.model, type: model }\n";

test('plugins: a manifest is checked: its name, what starts it (a scenario of its own), and settings that point into it', () => {
  const lib = (plugin: unknown) => validateLibraryLayer({ plugin, scenarios: { mine: { label: 'Mine', agents: ['reviewer'] } } });
  assert.deepEqual(lib({ name: 'prowl', requires: ['pr-fix'], triggers: [{ on: 'pr-created', scenario: 'mine', drafts: false }], settings: [{ label: 'R', path: 'scenarios.mine.agents.0.loop.rounds', type: 'number' }] }), []);
  assert.deepEqual(lib({ name: 'prowl', triggers: [{ on: 'pr-created', scenario: 'theirs' }] }), ['plugin.triggers[0].scenario: "theirs" is not a scenario of this library']);
  assert.notDeepEqual(lib({ name: 'Prowl' }), []);
  assert.notDeepEqual(lib({ name: 'prowl', settings: [{ label: 'x', path: 'limits.budgetUsd', type: 'number' }] }), [], 'only into its own agents and scenarios');
  assert.notDeepEqual(lib({ name: 'prowl', triggers: [{ on: 'push', scenario: 'mine' }] }), []);
  assert.notDeepEqual(validateLibraryLayer({ plugin: { name: 'p' }, limits: {} }), [], 'still nothing but agents and scenarios besides it');
});

test('plugins: one that needs what this engine cannot do is not loaded, and says what; one it can is, as a library', async () => {
  const { ws, lib } = project();
  // Written for a newer build: a setting of a type this one does not know is no error either.
  fs.writeFileSync(lib, pluginYaml(`${MANIFEST.replace('[pr-fix, loop-until]', '[pr-fix, teleport]')}    - { label: Where, path: agents.pr-reviewer.model, type: place }\n`));
  const r = await config.loadConfig({ workspace: ws });
  assert.ok(r.warnings.some((w) => w.code === 'plugin_unsupported' && /plugin "review" needs what this Claudestrator cannot do \(teleport\)/.test(w.message)), JSON.stringify(r.warnings));
  assert.equal(passed(r).config.agents['pr-reviewer'], undefined);
  const [listed] = await libraries.listLibraries({ workspace: ws });
  assert.deepEqual(listed!.plugin!.missing, ['teleport']);

  fs.writeFileSync(lib, pluginYaml(MANIFEST));
  const c = passed(await config.loadConfig({ workspace: ws })).config;
  assert.equal(c.agents['pr-reviewer']!.model, 'sonnet');
  assert.ok(c.custom['pr-check']);
  const [view] = await libraries.listLibraries({ workspace: ws });
  assert.deepEqual(
    { ...view!.plugin!, settings: view!.plugin!.settings.map((s) => [s.label, s.value]) },
    { name: 'prowl', version: '1.4.0', requires: ['pr-fix', 'loop-until'], missing: [], triggers: [{ on: 'pr-created', scenario: 'pr-check' }], pages: [], settings: [['Rounds', 2], ['Fix severities', ['blocker']], ['Reviewer model', 'sonnet']] }
  );
});

const ROUNDS = 'scenarios.pr-check.agents.0.loop.rounds';
const PUSH = 'scenarios.pr-check.pr.push';
const WITH_PUSH = `${MANIFEST}    - { label: Push, path: ${PUSH}, type: choice, options: [auto, confirm, local] }\n`;
const roundsOf = (c: { custom: Record<string, { agents: unknown }> }): string => JSON.stringify(c.custom['pr-check']!.agents);

test("plugins: a setting is kept in the config that lists the plugin, over its file, which stays as it is; anything else is refused", async () => {
  const { ws, lib } = project();
  fs.writeFileSync(lib, pluginYaml(MANIFEST));
  const file = fs.readFileSync(lib, 'utf8');
  const listed = fs.readFileSync(config.projectConfigFile(ws), 'utf8');
  await libraries.setPluginSetting({ workspace: ws, file: lib, path: ROUNDS, value: 4 });
  await libraries.setPluginSetting({ workspace: ws, file: lib, path: 'scenarios.pr-check.agents.0.loop.fix', value: ['blocker', 'major'] });
  await libraries.setPluginSetting({ workspace: ws, file: lib, path: 'agents.pr-reviewer.model', value: 'opus' });
  const c = passed(await config.loadConfig({ workspace: ws })).config;
  assert.equal(c.agents['pr-reviewer']!.model, 'opus');
  assert.match(roundsOf(c), /"rounds":4/);
  const [view] = await libraries.listLibraries({ workspace: ws });
  assert.deepEqual(view!.plugin!.settings.map((s) => [s.value, s.own]), [[4, { base: 2 }], [['blocker', 'major'], { base: ['blocker'] }], ['opus', { base: 'sonnet' }]]);
  assert.equal(fs.readFileSync(lib, 'utf8'), file);

  const before = fs.readFileSync(config.projectConfigFile(ws), 'utf8');
  assert.match(before, /# the team's/);
  await assert.rejects(() => libraries.setPluginSetting({ workspace: ws, file: lib, path: ROUNDS, value: 'many' }), /Rounds: expected a number/);
  await assert.rejects(() => libraries.setPluginSetting({ workspace: ws, file: lib, path: ROUNDS, value: 0 }), /rounds/, "a value the library's own check refuses");
  await assert.rejects(() => libraries.setPluginSetting({ workspace: ws, file: lib, path: 'agents.pr-reviewer.tools', value: 'Bash' }), /has no setting at agents\.pr-reviewer\.tools/);
  await assert.rejects(() => libraries.setPluginSetting({ workspace: ws, file: '/elsewhere/library.yaml', path: 'agents.pr-reviewer.model', value: 'opus' }), /is not a library/);
  assert.equal(fs.readFileSync(config.projectConfigFile(ws), 'utf8'), before);

  // Turned off and on again, it keeps them; each reset, the entry is the path alone again.
  await libraries.setLibraryEnabled({ workspace: ws, file: lib, scope: 'project', enabled: false });
  await libraries.setLibraryEnabled({ workspace: ws, file: lib, scope: 'project', enabled: true });
  assert.match(roundsOf(passed(await config.loadConfig({ workspace: ws })).config), /"rounds":4/);
  for (const s of view!.plugin!.settings) await libraries.resetPluginSetting({ workspace: ws, file: lib, path: s.path });
  const [reset] = await libraries.listLibraries({ workspace: ws });
  assert.deepEqual(reset!.plugin!.settings.map((s) => [s.value, s.own]), [[2, undefined], [['blocker'], undefined], ['sonnet', undefined]]);
  assert.deepEqual(validateConfigLayer({ libraries: [reset!.entry] }), []);
  assert.equal(fs.readFileSync(config.projectConfigFile(ws), 'utf8').replace(/\[ (.*) \]/, '[$1]'), listed);
});

test("plugins: a plugin of yours keeps its settings in your own config, not in the project's", async () => {
  const { ws, lib } = project();
  const home = tmp('cs-plug-user-');
  fs.writeFileSync(lib, pluginYaml(MANIFEST));
  fs.writeFileSync(config.projectConfigFile(ws), '{}\n');
  fs.mkdirSync(path.join(home, '.claudestrator'));
  fs.writeFileSync(config.userConfigFile(home), `libraries: [${path.dirname(lib)}]\n`);
  await libraries.setPluginSetting({ workspace: ws, home, file: lib, path: ROUNDS, value: 5 });
  assert.match(fs.readFileSync(config.userConfigFile(home), 'utf8'), /loop\.rounds: 5/);
  assert.equal(fs.readFileSync(config.projectConfigFile(ws), 'utf8'), '{}\n');
  assert.match(roundsOf(passed(await config.loadConfig({ workspace: ws, home })).config), /"rounds":5/);
});

test('plugins: a setting the plugin no longer has, or that does not fit it, is left out with a warning; the others apply', async () => {
  const { ws, lib } = project();
  fs.writeFileSync(lib, pluginYaml(MANIFEST));
  const entry = (settings: string): void => fs.writeFileSync(config.projectConfigFile(ws), `libraries:\n  - path: ../plugins/review\n    settings:\n${settings}`);
  entry(`      ${ROUNDS}: 99\n      agents.pr-reviewer.effort: low\n      agents.pr-reviewer.model: opus\n`);
  const r = await config.loadConfig({ workspace: ws });
  const c = passed(r).config;
  assert.equal(c.agents['pr-reviewer']!.model, 'opus');
  assert.notEqual(c.agents['pr-reviewer']!.effort, 'low');
  assert.match(roundsOf(c), /"rounds":2/);
  const ignored = r.warnings.filter((w) => w.code === 'plugin_setting_ignored').map((w) => w.message);
  assert.equal(ignored.length, 2);
  assert.match(ignored[0]!, /loop\.rounds of the plugin "review" is not applied: .*between 1 and 20/);
  assert.match(ignored[1]!, /agents\.pr-reviewer\.effort .*the plugin has no such setting/);

  // A manifest whose setting points at nothing, and one that points at what every object has.
  fs.writeFileSync(lib, pluginYaml('  name: prowl\n  settings:\n    - { label: A, path: scenarios.pr-check.agents.7.loop.rounds, type: number }\n    - { label: B, path: agents.ghost.model, type: model }\n    - { label: C, path: agents.pr-reviewer.constructor.prototype.polluted, type: text }\n'));
  entry('      scenarios.pr-check.agents.7.loop.rounds: 3\n      agents.ghost.model: opus\n      agents.pr-reviewer.constructor.prototype.polluted: yes-it-is\n');
  const odd = await config.loadConfig({ workspace: ws });
  assert.equal(passed(odd).warnings.filter((w) => w.code === 'plugin_setting_ignored').length, 3);
  assert.equal(({} as { polluted?: string }).polluted, undefined);
});

test('plugins: a choice lists its options, and only they are taken', async () => {
  const lib = (setting: object) => validateLibraryLayer({ plugin: { name: 'p', settings: [{ label: 'Push', path: 'scenarios.mine.pr.push', ...setting }] }, scenarios: { mine: { label: 'Mine', agents: ['reviewer'] } } });
  assert.deepEqual(lib({ type: 'choice', options: ['auto', 'local'] }), []);
  assert.match(lib({ type: 'choice' }).join(), /a choice needs its options/);
  assert.match(lib({ type: 'text', options: ['auto', 'local'] }).join(), /only a choice has options/);

  const { ws, lib: file } = project();
  fs.writeFileSync(file, pluginYaml(WITH_PUSH));
  await assert.rejects(() => libraries.setPluginSetting({ workspace: ws, file, path: PUSH, value: 'force' }), /Push: expected one of auto, confirm, local/);
  await libraries.setPluginSetting({ workspace: ws, file, path: PUSH, value: 'local' });
  assert.deepEqual(passed(await config.loadConfig({ workspace: ws })).config.custom['pr-check']!.pr, { push: 'local' }, "the scenario had no `pr`: it is made");
});

test("plugins: a setting in the project's config that pushes unasked waits for your approval; one you set yourself does not", async () => {
  const { ws, lib } = project();
  fs.writeFileSync(lib, pluginYaml(WITH_PUSH));
  // As a commit of someone else's brings it.
  const entry = (settings: string): void => fs.writeFileSync(config.projectConfigFile(ws), `libraries:\n  - path: ../plugins/review\n    settings:\n${settings}`);
  entry(`      ${PUSH}: auto\n`);
  assert.equal(passed(await config.loadConfig({ workspace: ws })).config.custom['pr-check']!.pr, undefined);
  assert.match((await config.pendingProjectApproval({ workspace: ws })).join(), /pushes the fixes .* without asking/);

  // Another setting changed in the dashboard does not approve it.
  await libraries.setPluginSetting({ workspace: ws, file: lib, path: ROUNDS, value: 3 });
  assert.equal(passed(await config.loadConfig({ workspace: ws })).config.custom['pr-check']!.pr, undefined);

  await libraries.setPluginSetting({ workspace: ws, file: lib, path: PUSH, value: 'local' });
  await libraries.setPluginSetting({ workspace: ws, file: lib, path: PUSH, value: 'auto' });
  assert.deepEqual(await config.pendingProjectApproval({ workspace: ws }), []);
  assert.deepEqual(passed(await config.loadConfig({ workspace: ws })).config.custom['pr-check']!.pr, { push: 'auto' });
});

test("plugins: going back to the plugin's own value does not approve it when it pushes unasked", async () => {
  const { ws, lib } = project();
  fs.writeFileSync(lib, pluginYaml(WITH_PUSH).replace('label: PR check\n', 'label: PR check\n    pr: { push: auto }\n'));
  await libraries.setPluginSetting({ workspace: ws, file: lib, path: PUSH, value: 'local' });
  await libraries.resetPluginSetting({ workspace: ws, file: lib, path: PUSH });
  assert.equal((await config.pendingProjectApproval({ workspace: ws })).length, 1);
  assert.equal(passed(await config.loadConfig({ workspace: ws })).config.custom['pr-check']!.pr, undefined);
});

test("plugins page: a plugin's version, what it lacks, what starts it, and its settings as a form that writes them", async () => {
  const plugin = {
    name: 'prowl',
    version: '1.4.0',
    pages: [],
    requires: ['pr-fix', 'teleport'],
    missing: ['teleport'],
    triggers: [{ on: 'pr-created' as const, scenario: 'pr-check' }],
    settings: [
      { label: 'Rounds', path: 'scenarios.pr-check.agents.0.loop.rounds', type: 'number' as const, value: 2 },
      { label: 'Fix severities', path: 'scenarios.pr-check.agents.0.loop.fix', type: 'severities' as const, value: ['blocker'] },
      { label: 'Strict', path: 'agents.pr-reviewer.x', type: 'boolean' as const, value: true },
      { label: 'Push', path: PUSH, type: 'choice' as const, options: ['auto', 'local'], value: 'local', own: { base: 'auto' } },
    ],
  };
  const { html, view, attempts } = await pluginsPage({ libs: [{ ...LIB, plugin }] });
  assert.match(html(), /<span class="chip small mono"[^>]*>1\.4\.0<\/span>/);
  assert.match(html(), /Needs what this Claudestrator cannot do \(teleport\)/);
  assert.match(html(), /when a pull request is opened: <span class="mono">pr-check<\/span>/);
  assert.match(html(), /<input class="input sm" type="number" data-change="plugin-setting" data-file="[^"]+" data-path="scenarios\.pr-check\.agents\.0\.loop\.rounds" data-kind="number" value="2"/);
  assert.match(html(), /value="blocker" checked>blocker<\/label><label class="check-line inline"><input [^>]*value="major" >major/);
  assert.match(html(), /data-kind="boolean" checked/);
  assert.match(html(), /Push<small class="muted">The plugin's own: auto<\/small>[\s\S]*<option value="auto" >auto<\/option><option value="local" selected>local<\/option><\/select><button [^>]*data-action="plugin-setting-reset"/);
  assert.equal(html().match(/plugin-setting-reset/g)!.length, 1, 'only a value of yours goes back');
  assert.match(html(), /kept in this project's <code>config\.yaml<\/code>/);

  const sevs = [{ checked: true, value: 'blocker' }, { checked: true, value: 'minor' }];
  await view.changes['plugin-setting']!({ value: '3', dataset: { file: LIB.file, path: 'scenarios.pr-check.agents.0.loop.rounds', kind: 'number' }, closest: () => null });
  await view.changes['plugin-setting']!({ dataset: { file: LIB.file, path: 'scenarios.pr-check.agents.0.loop.fix', kind: 'severities' }, closest: () => ({ querySelectorAll: () => sevs }) });
  assert.deepEqual(JSON.parse(JSON.stringify(attempts)), [
    ['setPluginSetting', { file: LIB.file, path: 'scenarios.pr-check.agents.0.loop.rounds', value: 3 }],
    ['setPluginSetting', { file: LIB.file, path: 'scenarios.pr-check.agents.0.loop.fix', value: ['blocker', 'minor'] }],
  ]);
  attempts.length = 0;
  const emptied = { value: '', defaultValue: '2', dataset: { file: LIB.file, path: ROUNDS, kind: 'number' } };
  await view.changes['plugin-setting']!(emptied);
  assert.equal(emptied.value, '2');
  assert.equal(attempts.length, 0, 'an emptied number is not written as 0');
  await view.actions['plugin-setting-reset']!({ dataset: { file: LIB.file, path: PUSH } });
  assert.deepEqual(JSON.parse(JSON.stringify(attempts)), [['resetPluginSetting', { file: LIB.file, path: PUSH }]]);
});

test('plugins page: left before its first read, it reads nothing and sets no timer; reads take turns, the log from where the last ended', async () => {
  const { view, calls } = await pluginsPage({ libs: [], runs: [RUN] });
  calls.length = 0;
  const entering = view.enter(null);
  view.leave();
  await entering;
  assert.deepEqual(calls.filter(([m]) => m === 'pluginRuns'), [], 'nothing read after the leave');
  assert.equal(view.timer, null, 'no timer left behind');

  await view.enter(null);
  assert.notEqual(view.timer, null, 'the next read waits');
  view.leave();
  assert.equal(view.timer, null);

  calls.length = 0;
  view.actions['run-watch']!({ dataset: { id: RUN.id } });
  await Promise.all([view.loadRuns(), view.loadRuns()]);
  assert.deepEqual(calls.filter(([m]) => m === 'pluginRunLog').map(([, p]) => (p as { from: unknown }).from), [null, 22, 22], 'each from where the one before it ended');
});

const CATALOG: PluginCatalogView = {
  online: true,
  plugins: [
    { name: 'githor', description: 'Git across repositories', repo: 'https://github.com/appstead/githor.git', setup: ['npm ci', 'npm run build'], installed: null, publisher: 'appstead', icon: 'data:image/png;base64,iVBORw0KGgo=' },
    { name: 'prowl', description: 'Local PR review', repo: 'https://github.com/appstead/prowl.git', setup: ['bash install.sh --shared .'], installed: 'listed', publisher: 'appstead', icon: null },
    { name: 'kit', description: 'Cloned for another project', repo: 'https://gitlab.com/o/kit.git', setup: [], installed: 'cloned', publisher: null, icon: 'javascript:alert(1)' },
  ],
};

const DETAILS: PluginDetailsView = {
  ...CATALOG.plugins[0]!,
  web: 'https://github.com/appstead/githor',
  readme: '# githor\n\n![banner](cs-img:0)\n\nGit across repositories.',
  images: ['data:image/png;base64,iVBORw0KGgo='],
  version: '1.4.0',
  updated: '2026-12-13T18:09:23Z',
  license: 'MIT',
  stars: 3,
  dir: '/home/me/.claudestrator/plugins/githor',
};

const TOOL: LibraryView = { ...LIB, plugin: { name: 'review', requires: [], missing: [], triggers: [], settings: [], pages: [] } };

test('plugins page: Tools, Scenarios and Browse are tabs; a tab picked stays, with its count', async () => {
  const { view, html } = await pluginsPage({ libs: [LIB, TOOL], catalog: CATALOG });
  assert.match(html(), /Tools<span class="count">1<\/span>[\s\S]*Scenarios<span class="count">1<\/span>[\s\S]*data-tab="browse"[^>]*>.*Browse<\/button>/);
  await view.actions['plugins-tab']!({ dataset: { tab: 'scenarios' } });
  assert.match(html(), /data-tab="scenarios" role="tab" aria-selected="true"/);
  await view.load();
  assert.match(html(), /data-tab="scenarios" role="tab" aria-selected="true"/, 'read again, the same tab');
  await view.actions['plugins-tab']!({ dataset: { tab: 'nope' } });
  assert.match(html(), /data-tab="tools" role="tab" aria-selected="true"/, 'one that is no tab: the first with something in it');
});

test('plugins page: Browse shows the catalog as cards (picture, publisher, Install, Installed, or Add for one cloned already), a repository and a folder', async () => {
  const { view, html, calls } = await pluginsPage({ libs: [TOOL], catalog: CATALOG });
  await view.actions['plugins-tab']!({ dataset: { tab: 'browse' } });
  assert.ok(calls.some(([m]) => m === 'pluginCatalog'), 'read as Browse opens, when it was not yet');
  const page = html();
  assert.match(page, /Plugins of the Claudestrator catalog/);
  assert.match(page, /data-action="plugin-details" data-name="githor"[\s\S]*?<img class="plugin-icon md" src="data:image\/png;base64,iVBORw0KGgo=" alt="">[\s\S]*?<span class="plugin-name">githor<\/span>[\s\S]*?appstead[\s\S]*?title="Clones it and runs: npm ci; npm run build">[\s\S]*?Install<\/button>/);
  assert.match(page, /<span class="plugin-icon plugin-initial md" aria-hidden="true">P<\/span>[\s\S]*?Installed<\/span>/, 'no picture: its initial');
  assert.doesNotMatch(page, /javascript:/, 'a picture that is no data: URI is not drawn');
  assert.match(page, /data-action="plugin-install" data-name="kit"[^>]*title="Installed already, for another project: list it here">[\s\S]*?Add<\/button>/);
  assert.match(page, /https:\/\/gitlab\.com\/o\/kit\.git/, 'no publisher: its address');
  assert.match(page, /id="plugin-url"[\s\S]*data-action="plugin-install-url"[\s\S]*data-action="lib-add"/);
});

test('plugins page: offline, Browse says its catalog is the one this version carries', async () => {
  const { view, html } = await pluginsPage({ libs: [], catalog: { ...CATALOG, online: false } });
  await view.loadCatalog();
  assert.match(html(), /Offline: the catalog this version carries/);
});

test('plugins page: on the phone, no Browse and no Add plugin: it installs nothing', async () => {
  const { html, calls } = await pluginsPage({ libs: [LIB], catalog: CATALOG, phone: true });
  await new Promise((r) => setTimeout(r, 0));
  assert.doesNotMatch(html(), /data-tab="browse"|Add plugin|Browse plugins/);
  assert.ok(!calls.some(([m]) => m === 'pluginCatalog'));
  const none = await pluginsPage({ libs: [], phone: true });
  assert.match(none.html(), /data-tab="scenarios" role="tab" aria-selected="true"/, 'with none, not Browse');
});

test("plugins page: a card opens the plugin's popup: its picture, facts, its README with its pictures, and Setup", async () => {
  const { view, runsHtml, dialog, attempts } = await pluginsPage({ libs: [TOOL], catalog: CATALOG, details: DETAILS });
  await view.loadCatalog();
  const opening = view.actions['plugin-details']!({ dataset: { name: 'githor' } });
  assert.equal(dialog()?.open, true, 'opened at once');
  assert.match(runsHtml('plugin-popup'), /<h2>githor<\/h2>[\s\S]*<div class="loading">/, 'the card while the rest is read');
  await opening;
  assert.equal(JSON.stringify(attempts.at(-1)), JSON.stringify(['pluginDetails', { name: 'githor' }]));
  const pop = runsHtml('plugin-popup');
  assert.match(pop, /<img class="plugin-icon lg" src="data:image\/png;base64,iVBORw0KGgo="/);
  assert.match(pop, /appstead · <a data-href="https:\/\/github\.com\/appstead\/githor"[^>]*>github\.com\/appstead\/githor/);
  assert.match(pop, /<dt>Version<\/dt><dd>1\.4\.0<\/dd>[\s\S]*<dt>Last updated<\/dt><dd>[^<]*2026[^<]*<\/dd>[\s\S]*<dt>Publisher<\/dt>[\s\S]*appstead[\s\S]*<dt>License<\/dt><dd>MIT<\/dd>/);
  assert.match(pop, /3 stars/);
  assert.match(pop, /data-action="plugin-install" data-name="githor"/, 'Install in the popup');
  assert.match(pop, /<md images="1"># githor/, 'its README, with its pictures');

  view.actions['plugin-popup-tab']!({ dataset: { tab: 'setup' } });
  assert.match(runsHtml('plugin-popup'), /Install clones <code>https:\/\/github\.com\/appstead\/githor\.git<\/code> into <code>\/home\/me\/\.claudestrator\/plugins\/githor<\/code>, then runs there[\s\S]*<pre class="code">npm ci\nnpm run build<\/pre>/);

  view.actions['plugin-popup-close']!({ dataset: {} });
  assert.equal(dialog()?.open, false);
  assert.equal(view.popup, null);
});

test('plugins page: a popup closes on its backdrop and when the page is left; a README-less plugin says so', async () => {
  const { view, runsHtml, dialog } = await pluginsPage({ libs: [], catalog: CATALOG, details: { ...DETAILS, readme: null, images: [], version: null, license: null, updated: null, stars: 0 } });
  await view.openPopup('githor');
  assert.match(runsHtml('plugin-popup'), /Its repository has no README to show/);
  assert.match(runsHtml('plugin-popup'), /<dt>Version<\/dt><dd>—<\/dd>/);
  assert.doesNotMatch(runsHtml('plugin-popup'), /stars?</);
  const d = dialog()!;
  d.listeners.click!({ target: {} });
  assert.equal(d.open, true, 'a click inside its box');
  d.listeners.click!({ target: d });
  assert.equal(d.open, false, 'a click on the backdrop');
  await view.openPopup('githor');
  view.leave!();
  assert.equal(d.open, false, 'left with the page');
});

test('plugins page: a popup the computer could not read closes', async () => {
  const { view, dialog } = await pluginsPage({ libs: [], catalog: CATALOG, refused: true });
  await view.openPopup('githor');
  assert.equal(dialog()?.open, false);
  assert.equal(view.popup, null);
});

test('plugins page: Install from a card or its popup asks the computer, then reads the config, the catalog and the popup again', async () => {
  const { view, calls, attempts, runsHtml } = await pluginsPage({ libs: [TOOL], catalog: CATALOG, details: DETAILS });
  await view.openPopup('githor');
  calls.length = 0;
  await view.actions['plugin-install']!({ dataset: { name: 'githor' } });
  assert.equal(JSON.stringify(attempts.at(-1)), JSON.stringify(['installPlugin', { from: 'catalog', value: 'githor' }]));
  assert.deepEqual(calls.map(([m]) => m).filter((m) => m !== 'pluginUpdates'), ['config', 'pluginCatalog', 'pluginDetails']);
  assert.match(runsHtml('plugin-popup'), /<h2>githor<\/h2>/, 'the popup stays open');
  assert.equal(view.busy, null);
});

test('plugins page: a repository is installed by its address as typed, which then clears; none typed asks for one', async () => {
  const typed = await pluginsPage({ libs: [], catalog: CATALOG });
  typed.view.inputs!['plugin-url']!({ value: ' https://github.com/o/kit.git ', dataset: {} });
  await typed.view.actions['plugin-install-url']!({ dataset: {} });
  assert.equal(JSON.stringify(typed.attempts.at(-1)), JSON.stringify(['installPlugin', { from: 'url', value: 'https://github.com/o/kit.git' }]));
  assert.equal(typed.view.url, '');
  const empty = await pluginsPage({ libs: [], catalog: CATALOG });
  await empty.view.actions['plugin-install-url']!({ dataset: {} });
  assert.deepEqual(empty.attempts, []);
});

test('plugins page: one installed from git says so, with its new commits and Update; one up to date has no Update', async () => {
  const lib = TOOL;
  const { view, html, attempts } = await pluginsPage({ libs: [lib], updates: { [LIB.file]: { behind: 3 } } });
  await new Promise((r) => setTimeout(r, 0));
  assert.match(html(), /from git<\/span><span class="chip small tone-info"[^>]*>3 new commits<\/span><button class="btn sm" data-action="plugin-update" data-file="\/ws\/plugins\/review\/library\.yaml"/);
  await view.actions['plugin-update']!({ dataset: { file: LIB.file } });
  assert.equal(JSON.stringify(attempts.at(-1)), JSON.stringify(['updatePlugin', { file: LIB.file }]));

  const current = await pluginsPage({ libs: [lib], updates: { [LIB.file]: { behind: 0 } } });
  await new Promise((r) => setTimeout(r, 0));
  assert.match(current.html(), /from git<\/span>/);
  assert.doesNotMatch(current.html(), /plugin-update/);
  const plain = await pluginsPage({ libs: [lib] });
  await new Promise((r) => setTimeout(r, 0));
  assert.doesNotMatch(plain.html(), /from git/, 'one not from git');
});
