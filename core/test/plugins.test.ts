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
import { validateConfigLayer } from '../src/protocol';
import type { LibraryView } from '../src/wire';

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
}

/** `refused`: the computer answers the page's request with an error (the page's `attempt` then gives undefined). */
async function pluginsPage({ libs, refused = false }: { libs: LibraryView[]; refused?: boolean }) {
  const regions: Record<string, string> = {};
  const attempts: [string, unknown][] = [];
  const views: Record<string, PageView> = {};
  const data = {
    ok: true,
    root: '/ws',
    libraries: libs,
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
    call: async (method: string) => (method === 'config' ? data : blank),
    attempt: async (method: string, params: unknown) => (attempts.push([method, params]), refused ? undefined : { changed: true }),
    toast: () => undefined,
    loadOverview: async () => undefined,
    $: () => null,
    $$: () => [],
  };
  const CS = new Proxy(known, { get: (t, k: string) => (k in t ? t[k] : blank) });
  const script = fs.readFileSync(path.join(__dirname, '..', 'page', 'config.js'), 'utf8');
  vm.runInNewContext(script, { window: { CS }, document: { body: {}, addEventListener() {} }, setTimeout, clearTimeout, console });
  await views.plugins!.load();
  return { html: () => regions.plugins ?? '', attempts, view: views.plugins! };
}

const LIB: LibraryView = { file: '/ws/plugins/review/library.yaml', label: 'review', scope: 'project', entry: '../plugins/review', enabled: true, exists: true, agents: ['pr-reviewer'], scenarios: ['pr-check'] };

test('plugins page: each plugin with its switch, where it is listed, its agents and scenarios, and Remove', async () => {
  const { html } = await pluginsPage({ libs: [LIB] });
  assert.match(html(), /data-action="lib-add">.*Add plugin…/);
  assert.match(html(), /<section class="card plugin-card " data-file="\/ws\/plugins\/review\/library\.yaml">/);
  assert.match(html(), /data-change="plugin-enabled" data-file="\/ws\/plugins\/review\/library\.yaml" data-kind="project" aria-label="review on" checked>/);
  assert.match(html(), /this project<\/span>/);
  assert.match(html(), /data-name="agents" class="mono">pr-reviewer<\/a><span class="chip small">review<\/span><span class="muted small">Reviews a PR\.<\/span>/);
  assert.match(html(), /data-action="sc-view-diagram" data-id="pr-check">PR check<\/a><span class="muted small">One reviewer<\/span>/);
  assert.match(html(), /data-action="lib-remove" data-file="\/ws\/plugins\/review\/library\.yaml" data-kind="project">/);
});

test('plugins page: one turned off, one missing and one that does not parse each say so; none at all says how to add one', async () => {
  const { html } = await pluginsPage({ libs: [{ ...LIB, enabled: false }, { ...LIB, label: 'gone', exists: false }, { ...LIB, label: 'bad', error: 'bad indentation' }] });
  assert.match(html(), /plugin-card off[\s\S]*Off: listed, and none of its agents or scenarios load\./);
  assert.match(html(), /<span class="mono">pr-check<\/span>/, "a scenario of one turned off has no diagram to open");
  assert.match(html(), /Not found at \/ws\/plugins\/review\/library\.yaml/);
  assert.match(html(), /bad indentation/);
  assert.match((await pluginsPage({ libs: [] })).html(), /No plugins yet/);
});

test('plugins page: the switch turns a plugin off; one the computer would not turn off goes back as it was', async () => {
  const { view, attempts } = await pluginsPage({ libs: [LIB] });
  const card = { querySelector: () => ({ textContent: 'review' }) };
  const el = { checked: false, dataset: { file: LIB.file, kind: 'project' }, closest: () => card };
  await view.changes['plugin-enabled']!(el);
  // Made in the page's own context: compared as data.
  assert.deepEqual(JSON.parse(JSON.stringify(attempts)), [['setLibraryEnabled', { file: LIB.file, scope: 'project', enabled: false }]]);

  const refused = await pluginsPage({ libs: [LIB], refused: true });
  const el2 = { checked: false, dataset: { file: LIB.file, kind: 'project' }, closest: () => card };
  await refused.view.changes['plugin-enabled']!(el2);
  assert.equal(el2.checked, true);
});
