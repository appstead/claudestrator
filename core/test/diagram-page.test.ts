// The scenario diagram (page/diagram*.ts) opened to look at, run as the page runs it: the compiled scripts in one
// context of their own, with the shell (window.CS) reduced to what records what the view draws and asks the host.
import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';

interface Step {
  name: string;
  [k: string]: unknown;
}
interface Draft {
  id: string | null;
  label: string;
  steps: Step[];
  dirty: boolean;
  readonly?: boolean;
}
interface DiagramView {
  enter(route: unknown): Promise<void>;
  actions: Record<string, (el: unknown) => unknown>;
  change(fn: (d: Draft) => void, opts?: { side?: boolean; route?: boolean }): void;
  save(): Promise<boolean>;
  step(from: 'undo' | 'redo'): Promise<void>;
  draft(): Draft;
}

const AGENTS = [
  { name: 'planner', output: 'plan', enabled: true, color: 'blue', model: 'opus', effort: 'high' },
  { name: 'developer', output: 'code', enabled: true, color: 'green', model: 'sonnet', effort: 'medium' },
  { name: 'reviewer', output: 'verdict', enabled: true, color: 'purple', model: 'opus', effort: 'high' },
  { name: 'verifier', output: 'readiness', enabled: true, color: 'cyan', model: 'opus', effort: 'high' },
];

function diagramPage() {
  const html: Record<string, string> = {};
  const saved: unknown[] = [];
  const classes = new Set<string>();
  const S = { ui: {} as { diagram?: Draft | null; diagramEdit?: Draft | null; dgSideCollapsed?: boolean }, route: { name: 'scenario-diagram' } as Record<string, unknown>, draft: {} };
  const views: Record<string, unknown> = { home: { scenarioAgents: () => [], scenarioIds: () => ['deliver', 'readiness', 'mine'] } };
  const config = {
    ok: true,
    agents: AGENTS,
    config: {
      limits: { reviewRounds: 3 },
      pipeline: ['planner', 'developer', 'reviewer'],
      scenarios: { readiness: ['verifier'] },
      custom: { mine: { label: 'Mine', description: 'My own', agents: [{ name: 'developer' }, { name: 'reviewer', approve: {} }], intake: {} } },
    },
  };
  const attrs: Record<string, string> = {};
  const el = () => ({ dataset: {} as Record<string, string>, innerHTML: '', style: {} as Record<string, string>, classList: { toggle: (c: string, on: boolean) => void (on ? classes.add(c) : classes.delete(c)), add() {}, remove() {}, contains: () => false }, setAttribute: (k: string, v: string) => void (attrs[k] = v), focus() {}, select() {}, scrollIntoView() {} });
  const known: Record<string, unknown> = {
    S,
    views,
    OUTPUT_INFO: {},
    EFFORT_LABEL: {},
    esc: (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
    icon: (name: string) => `<i data-icon="${name}"></i>`,
    plural: (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`,
    agentColor: (c: string) => `c-${c}`,
    modelChoices: () => [],
    scInfo: (id: string) => ({ deliver: { label: 'Deliver', hint: 'Plan, code, review', custom: false }, readiness: { label: 'Readiness', hint: 'Is it done?', custom: false }, mine: { label: 'Mine', hint: 'My own', custom: true } })[id] ?? { label: id, hint: '', custom: false },
    patch: (region: string, h: string) => ((html[region] = h), true),
    call: async (method: string) => (method === 'config' ? config : method === 'previewScenario' ? Promise.reject(new Error('none')) : {}),
    attempt: async (method: string, params: unknown) => void saved.push([method, params]),
    okConfig: () => ({ ok: true, custom: [{ id: 'mine', label: 'Mine', source: 'project' }], removedScenarios: [] }),
    loadOverview: async () => {},
    persist: () => {},
    debounce: (_k: string, fn: () => void) => fn(),
    toast: () => {},
    go: async () => {},
    $: () => el(),
    $$: () => [],
  };
  const CS = new Proxy(known, { get: (t, k: string) => (k in t ? t[k] : () => '') });
  const listeners = { addEventListener() {}, activeElement: null as null | { dataset: Record<string, string> } };
  const ctx = vm.createContext({ window: { CS }, document: listeners, Element: class {}, HTMLElement: class {}, HTMLInputElement: class {}, ResizeObserver: class { observe() {} disconnect() {} } });
  for (const f of ['scenarios.js', 'diagram-model.js', 'diagram-canvas.js', 'diagram-side.js', 'diagram.js']) vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'page', f), 'utf8'), ctx, { filename: f });
  const view = views['scenario-diagram'] as DiagramView;
  const open = async (route: Record<string, unknown>) => {
    S.route = { name: 'scenario-diagram', ...route };
    await view.enter(S.route);
  };
  /** Changes something as typing in the field `input` does. */
  const type = (input: string, fn: (d: Draft) => void) => {
    listeners.activeElement = { dataset: { input } };
    view.change(fn, { side: false, route: false });
    listeners.activeElement = null;
  };
  return { view, open, html, S, saved, classes, attrs, type, config };
}

test('diagram page: a built-in scenario is drawn to look at, by its agents, and nothing on it changes or saves', async () => {
  const p = diagramPage();
  await p.open({ scenario: 'deliver', view: true });
  const d = p.view.draft();
  assert.deepEqual([d.id, d.readonly, d.steps.map((s) => s.name)], ['deliver', true, ['planner', 'developer', 'reviewer']], "Deliver's steps are the pipeline");
  assert.ok(p.classes.has('dg-view'), 'the page hides what adds and moves steps');
  assert.match(p.html['dg-head']!, /Built in\. Your changes stay in this workspace/);
  assert.match(p.html['sc-list']!, /sc-row on" data-action="sc-open" data-id="deliver"/, 'beside the list of scenarios, marked in it');
  assert.ok(p.classes.has('side-none'), 'no panel until a step is picked');
  assert.match(p.html['dg-head']!, /data-action="diagram-copy"[^>]*>.*Edit a copy/, 'a built-in one is edited as a copy');
  assert.doesNotMatch(p.html['dg-head']!, /dg-save/);
  p.view.actions['dg-select']!({ dataset: { i: '0' } });
  assert.ok(!p.classes.has('side-none'));
  assert.match(p.html['dg-side']!, /<fieldset class="dg-view-side" disabled>/, 'the panel only shows');
  assert.match(p.html['dg-side']!, /^<button[^>]*data-action="dg-deselect"/, 'and closes');
  assert.match(p.html['dg-flow']!, /planner[\s\S]*developer[\s\S]*reviewer/);

  p.view.change((x) => void x.steps.pop());
  assert.equal(p.view.draft().steps.length, 3, 'a change does nothing');
  assert.equal(p.view.draft().dirty, false);
  assert.equal(await p.view.save(), false);
  assert.deepEqual(p.saved, [], 'and nothing is written');

  await p.open({ scenario: 'readiness', view: true });
  assert.deepEqual(p.view.draft().steps.map((s) => s.name), ['verifier'], 'a built-in report by its scenario list');
});

test("diagram page: your own scenario is drawn as saved; looking at it keeps a diagram's unsaved changes for when it is edited again", async () => {
  const p = diagramPage();
  await p.open({ scenario: 'mine' });
  assert.equal(p.view.draft().readonly, undefined, 'opened to edit');
  p.view.change((x) => void x.steps.push({ name: 'planner' }));
  assert.equal(p.view.draft().dirty, true);

  await p.open({ scenario: 'mine', view: true });
  const seen = p.view.draft();
  assert.deepEqual([seen.readonly, seen.dirty, seen.steps.map((s) => s.name)], [true, false, ['developer', 'reviewer']], 'what config.yaml has, not the unsaved draft');
  assert.match(p.html['dg-head']!, /data-action="nav-diagram" data-id="mine"/, 'Edit opens the same one');
  assert.equal(p.S.ui.diagramEdit && p.S.ui.diagramEdit.steps.length, 3, 'the unsaved changes are put aside');

  await p.open({ scenario: 'mine' });
  assert.deepEqual([p.view.draft().readonly, p.view.draft().dirty, p.view.draft().steps.map((s) => s.name)], [undefined, true, ['developer', 'reviewer', 'planner']], 'and come back when it is edited');
  assert.equal(p.S.ui.diagramEdit, null);
  assert.ok(!p.classes.has('dg-view'));
});

test('diagram page: the side panel hides and shows from beside Fit, stays hidden for the next diagram, and comes back for a step picked', async () => {
  const p = diagramPage();
  await p.open({ scenario: 'deliver', view: true });
  assert.ok(!p.classes.has('side-collapsed'));
  assert.equal(p.attrs['aria-label'], 'Hide the side panel');
  assert.match(p.html['dg-side-toggle']!, /sidebar-right/, 'the toggle beside Fit');
  assert.doesNotMatch(p.html['dg-side']!, /dg-side-toggle/, 'and none on the panel');
  p.view.actions['dg-side-toggle']!({ dataset: {} });
  assert.equal(p.S.ui.dgSideCollapsed, true);
  assert.ok(p.classes.has('side-collapsed'), 'the canvas takes the width');
  assert.equal(p.attrs['aria-label'], 'Show the side panel');

  await p.open({ scenario: 'mine', view: true });
  assert.ok(p.classes.has('side-collapsed'), 'the next diagram opens with it hidden too');
  p.view.actions['dg-select']!({ dataset: { i: '0' } });
  assert.equal(p.S.ui.dgSideCollapsed, false, 'a step picked brings it back');
  assert.ok(!p.classes.has('side-collapsed'));
  assert.equal(p.attrs['aria-label'], 'Hide the side panel');
});

test('diagram page: undo takes back one change at a time (a text typed in one field is one), redo brings it again, and a new change ends it', async () => {
  const p = diagramPage();
  await p.open({ scenario: 'mine' });
  const now = () => [p.view.draft().label, p.view.draft().steps.length, p.view.draft().dirty];
  assert.match(p.html['dg-undo']!, /data-action="dg-undo"[^>]* disabled/, 'nothing to undo yet');
  for (const label of ['M', 'My', 'My way']) p.type('dg-label', (d) => void (d.label = label));
  p.view.change((d) => void d.steps.push({ name: 'planner' }));
  assert.deepEqual(now(), ['My way', 3, true]);
  assert.doesNotMatch(p.html['dg-undo']!, /data-action="dg-undo"[^>]* disabled/);

  await p.view.step('undo');
  assert.deepEqual(now(), ['My way', 2, true]);
  await p.view.step('undo');
  assert.deepEqual(now(), ['Mine', 2, false], 'all that was typed at once, and nothing left to save');
  await p.view.step('undo');
  assert.deepEqual(now(), ['Mine', 2, false], 'no further');
  await p.view.step('redo');
  await p.view.step('redo');
  assert.deepEqual(now(), ['My way', 3, true]);

  await p.view.step('undo');
  p.view.change((d) => void d.steps.pop());
  await p.view.step('redo');
  assert.deepEqual(now(), ['My way', 1, true], 'a new change has nothing after it to bring again');

  await p.open({ scenario: 'readiness', view: true });
  await p.view.step('undo');
  assert.equal(p.view.draft().id, 'readiness', 'one only looked at has nothing to undo');
});

test("diagram page: the way says what each step does and how it ends, the outputs' loop framed, a branch with both its arms", async () => {
  const p = diagramPage();
  await p.open({ scenario: 'deliver', view: true });
  assert.match(p.html['dg-flow']!, /Ticket[\s\S]*planner[\s\S]*Commit[\s\S]*You confirm[\s\S]*Draft PRs/);
  await p.open({ scenario: 'readiness', view: true });
  assert.match(p.html['dg-flow']!, /verifier[\s\S]*Report/);
  assert.doesNotMatch(p.html['dg-flow']!, /Draft PRs/, 'a report opens no pull requests');

  await p.open({ scenario: 'mine' });
  p.view.change((d) => void d.steps.push({ name: 'planner', when: { on: 'reviewer', if: { severity: 'major' } } }));
  assert.match(p.html['dg-flow']!, /Branch: reviewer found major or worse\?[\s\S]*yes[\s\S]*planner[\s\S]*no[\s\S]*goes on/);
});

test('diagram page: a Parallel, a Loop and an unknown agent are drawn as they are, and each says what it is when picked', async () => {
  const p = diagramPage();
  const el = (dataset: Record<string, string>) => ({ dataset });
  const side = () => p.html['dg-side']!;
  await p.open({ scenario: 'mine' });
  p.view.change((d) => {
    d.steps = [
      { name: 'developer', loop: { rounds: 2, until: { major: 1 }, fix: ['major'] } },
      { name: 'reviewer', loop: { rounds: 2, until: { major: 1 }, fix: ['major'] } },
      { name: 'reviewer', parallel: 1 },
      { name: 'verifier', parallel: 1 },
      { name: 'planner', when: { on: 'reviewer', if: { severity: 'major' } } },
      { name: 'ghost' },
    ] as Step[];
  });
  const flow = p.html['dg-flow']!;
  assert.match(flow, /dg-loop dg-own[\s\S]*Loop: [^<]*2 rounds at most[\s\S]*developer[\s\S]*reviewer/);
  assert.match(flow, /class="dg-parallel [\s\S]*<span>Parallel<\/span>[\s\S]*dg-lanes[\s\S]*verifier/);
  assert.match(flow, /dg-step bad [\s\S]*?ghost[\s\S]*?no such agent/);

  p.view.actions['dg-block']!(el({ kind: 'parallel', i: '2' }));
  assert.match(side(), /PARALLEL[\s\S]*data-action="dg-select" data-i="2"[\s\S]*data-i="3"[\s\S]*Run them one after another/);
  p.view.actions['dg-block']!(el({ kind: 'loop', i: '0' }));
  assert.match(side(), /LOOP[\s\S]*data-change="dg-loop-rounds"[\s\S]*<option value="2" selected>[\s\S]*data-change="dg-loop-until" data-sev="blocker"[^>]*><option value="" selected>not counted/);
  assert.match(side(), /data-change="dg-loop-fix" data-sev="blocker" data-i="0" >[\s\S]*data-sev="major" data-i="0" checked/);
  p.view.actions['dg-block']!(el({ kind: 'branch', i: '4' }));
  assert.match(side(), /BRANCH[\s\S]*data-change="dg-branch-on"[\s\S]*<option value="reviewer" selected>[\s\S]*Then<\/h4>[\s\S]*planner[\s\S]*Otherwise<\/h4>[\s\S]*nothing: the task goes on/);
  p.view.actions['dg-select']!(el({ i: '5' }));
  assert.match(side(), /STEP 6 OF 6[\s\S]*No agent called ghost\. Pick one, or remove the step\./);
  p.view.actions['dg-select']!(el({ i: '2' }));
  assert.match(side(), /Take out of the Parallel/);
  p.view.actions['dg-create']!(el({ i: '1' }));
  assert.match(side(), /NEW AGENT[\s\S]*between developer and reviewer/);

  // A Parallel run one after another again: its steps stay, the frame goes.
  p.view.actions['dg-unblock']!(el({ kind: 'parallel', i: '2' }));
  assert.deepEqual(p.view.draft().steps.map((s) => s.name), ['developer', 'reviewer', 'reviewer', 'verifier', 'planner', 'ghost']);
  assert.doesNotMatch(p.html['dg-flow']!, /class="dg-parallel /);
});

test('diagram page: what you approve after a step says so beside it; a config with errors says them in place of the diagram', async () => {
  const p = diagramPage();
  await p.open({ scenario: 'mine' });
  p.view.actions['dg-approve']!({ dataset: { i: '1' } });
  assert.match(p.html['dg-side']!, /YOU APPROVE[\s\S]*After reviewer[\s\S]*data-input="dg-approve-text" data-i="1"/);

  Object.assign(p.config, { ok: false, errors: ['agents.x: <no> output'] });
  await p.open({ scenario: 'mine' });
  assert.match(p.html['dg-head']!, /The config has errors, so the diagram cannot be drawn[\s\S]*agents\.x: &lt;no> output/);
});
