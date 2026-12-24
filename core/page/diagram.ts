// A custom scenario drawn as a diagram: the ticket, its steps left to right, the approvals and the review loop the
// steps' outputs make, and how it finishes. Changes stay on the page until Save writes them to config.yaml as the
// scenario's `agents:`, the same list the Scenarios page edits as chips. This is the view: what you do on it changes the
// draft (diagram-model.ts), which diagram-canvas.ts draws and diagram-side.ts shows in the right column.

type DgPreview = Rpc['previewScenario']['result'];

/**
 * What the right column shows: the scenario, the ticket, a step, a block (by its first step), or a new agent for an
 * arrow (its place and blocks).
 */
type DgSelection =
  | { kind: 'scenario' }
  | { kind: 'start' }
  | { kind: 'step'; i: number }
  | { kind: 'block'; type: 'parallel' | 'branch' | 'loop'; i: number }
  | { kind: 'approve'; i: number }
  | { kind: 'create'; at: number; parallel?: number; when?: StepWhen; loop?: LoopRule };

interface DiagramView extends View {
  c: DgConfig | null;
  preview: DgPreview | null;
  sel: DgSelection;
  zoom: number;
  /** The arrow whose add menu is open. */
  adding: number | null;
  /** What its menu adds: a step, the first agent of a new Parallel, or the first step of a new Branch. */
  addMode: 'agent' | 'parallel' | 'branch';
  query: string;
  /** The draft as it was before each change (undo), and before each undo (redo), as JSON. */
  undo: string[];
  redo: string[];
  draft(): DiagramDraft;
  load(): Promise<void>;
  render(): void;
  renderFlow(): void;
  renderSide(): void;
  renderHead(): void;
  change(fn: (d: DiagramDraft) => void, opts?: { side?: boolean; route?: boolean }): void;
  save(): Promise<boolean>;
  /** Steps back (or forward again) by one change. */
  step(from: 'undo' | 'redo'): Promise<void>;
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
interface Views {
  'scenario-diagram': DiagramView;
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars
interface UiState {
  /** The diagram on screen with its unsaved changes, so a reload of the page keeps them. */
  diagram?: DiagramDraft | null;
  /** A diagram's unsaved changes put aside while another scenario is only looked at, for when it opens to edit again. */
  diagramEdit?: DiagramDraft | null;
}

(function () {
  const { call, attempt, toast, icon, esc, $, $$, plural, views, patch, debounce, persist, go, S, loadOverview, scInfo } = window.CS;
  const { v, agentOf, asEffort, fromConfig, fresh, problems, sameWhen, blockEnd, placed, blockOf, newParallel, CONDITIONS, conditionOf, defaultWhen, approveWhy } = dgModel;
  const { flowHtml, edgeCtx, finishEdge } = dgCanvas;
  const { sideHtml, routeHtml } = dgSide;
  const ZOOMS = [0.5, 0.67, 0.8, 0.9, 1, 1.1, 1.25];

  views['scenario-diagram'] = {
    c: null,
    preview: null,
    sel: { kind: 'scenario' },
    zoom: 1,
    adding: null,
    addMode: 'agent',
    query: '',
    undo: [],
    redo: [],
    draft() {
      if (!S.ui.diagram) S.ui.diagram = this.c ? fresh(this.c) : { id: null, label: 'New scenario', description: '', steps: [], intake: {}, dirty: false };
      return S.ui.diagram;
    },
    async enter(route) {
      // Looked at, it stands beside the list of scenarios; edited, it has the page.
      const looking = Boolean(route.view);
      const board = `<div class="dg-layout">
          <div class="dg-board">
            <div class="dg-canvas" tabindex="-1"><div class="dg-flow" data-region="dg-flow"></div><div class="dg-route" data-region="dg-route"></div></div>
            <div class="dg-bar"><div class="dg-toolbar" role="toolbar" aria-label="Add a step: click, or drag onto a wire"><button class="btn sm" draggable="true" data-tool="agent" data-action="dg-add" data-i="-1" title="Add an agent at the end, or drag it onto a wire">${icon('users')}Agent</button><button class="btn sm" draggable="true" data-tool="approve" data-action="dg-approve-add" data-i="-1" title="The task waits for you after the selected step, after the last one, or on the wire you drop it on">${icon('hand')}You approve</button><button class="btn sm" draggable="true" data-tool="parallel" data-action="dg-add" data-i="-1" data-kind="parallel" title="Read-only agents that start together: at the end, or on the wire you drop it on">${icon('activity')}Parallel</button><button class="btn sm" draggable="true" data-tool="branch" data-action="dg-add" data-i="-1" data-kind="branch" title="Steps that run only when an earlier result holds: at the end, or on the wire you drop it on">${icon('branch')}Branch</button><button class="btn sm" draggable="true" data-tool="loop" data-action="dg-loop-on" data-i="-1" title="Choose which steps run again, and how many rounds">${icon('refresh')}Loop</button></div>
            <div class="dg-toolbar" data-region="dg-undo"></div>
            <span class="grow"></span>
            <div class="dg-zoom"><button class="icon-btn" data-action="dg-zoom" data-level="-1" aria-label="Zoom out">−</button><span class="small" data-region="dg-zoom">100%</span><button class="icon-btn" data-action="dg-zoom" data-level="1" aria-label="Zoom in">${icon('plus')}</button><button class="btn ghost sm" data-action="dg-fit">Fit</button><button class="icon-btn" data-action="dg-side-toggle" aria-controls="dg-side" data-tip-below data-region="dg-side-toggle"></button></div></div>
          </div>
          <div class="dg-side" id="dg-side" data-region="dg-side"></div>
        </div>`;
      $('#view')!.innerHTML = `<div class="sc-split ${looking ? '' : 'alone'}">${looking ? '<div class="sc-list" data-region="sc-list"></div>' : ''}<div class="sc-main dg-page"><div data-region="dg-head"></div>${board}</div></div>`;
      resized.disconnect();
      const canvas = $('.dg-canvas');
      if (canvas) resized.observe(canvas);
      this.undo = [];
      this.redo = [];
      // A reload comes back to the diagram it left, with its changes; another scenario starts over ("New scenario"
      // clears it before it comes here). Looking at one puts the changes of the one being edited aside, and opening
      // that one to edit again brings them back.
      const kept = S.ui.diagram;
      const view = Boolean(route.view);
      if (kept && (kept.id !== (route.scenario || null) || Boolean(kept.readonly) !== view)) {
        if (view && !kept.readonly && kept.dirty) S.ui.diagramEdit = kept;
        S.ui.diagram = null;
      }
      const aside = S.ui.diagramEdit;
      if (!view && !S.ui.diagram && aside && aside.id && aside.id === route.scenario) {
        S.ui.diagram = aside;
        S.ui.diagramEdit = null;
      }
      this.sel = { kind: 'scenario' };
      this.adding = null;
      await this.load();
    },
    async load() {
      const [data] = await Promise.all([call('config'), loadOverview()]);
      this.c = data.ok ? data : null;
      if (!this.c) {
        patch('dg-head', `<h1>Scenarios</h1><div class="banner error">${icon('alert')}<div><b>The config has errors, so the diagram cannot be drawn.</b>${data.ok ? '' : `<ul>${data.errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>`}</div><button class="btn sm" data-action="open-config">Open config.yaml</button></div>`);
        return;
      }
      const route = S.route.scenario;
      // One to look at is drawn from the config each time: your own or a library's as saved, a built-in one by its
      // agents. One that is gone shows nothing.
      if (S.route.view && route) {
        S.ui.diagram = viewOf(this.c, route);
        persist();
        await refreshPreview();
        this.render();
        return;
      }
      const d = S.ui.diagram;
      if (d && d.id && !this.c.config.custom[d.id]) S.ui.diagram = null; // deleted elsewhere
      if (!S.ui.diagram && route) S.ui.diagram = fromConfig(this.c, route);
      const now = this.draft();
      if (now.id && !now.dirty) S.ui.diagram = fromConfig(this.c, now.id);
      else if (now.id) {
        // Unsaved changes stay; a step whose instructions are in a file shows the file as it is now.
        const saved = this.c.config.custom[now.id]!.agents;
        for (const st of now.steps) {
          const there = saved.find((x) => x.name === st.name);
          if (st.instructionsFile && there && there.instructionsFile === st.instructionsFile) st.instructions = there.instructions ?? '';
        }
      }
      persist();
      await refreshPreview();
      this.render();
    },
    refresh() {
      return this.load();
    },
    onConfig() {
      void this.load();
    },
    leave() {
      resized.disconnect();
      this.adding = null;
    },
    render() {
      // Looking at one: what adds or moves a step is not there, and the right column only shows.
      $('.dg-page')?.classList.toggle('dg-view', Boolean(this.draft().readonly));
      sideShown(!S.ui.dgSideCollapsed);
      this.renderHead();
      this.renderFlow();
      this.renderSide();
    },
    renderHead() {
      const d = this.draft();
      const errors = problems(d).length;
      if (d.readonly) {
        patch('sc-list', views.scenarios.listHtml(d.id));
        patch('dg-head', views.scenarios.headHtml(d.id || '', { form: 'diagram', broken: errors > 0 || !d.steps.length }));
        return;
      }
      const state = !d.id ? 'Not saved yet' : d.dirty ? 'Changes not saved' : 'Saved to config.yaml';
      patch(
        'dg-head',
        `<div class="sc-head">
          <button class="icon-btn" data-action="dg-back" aria-label="Back to the scenarios" title="Back to the scenarios">${icon('back')}</button>
          <div class="grow"><h2>${esc(d.label || 'New scenario')}</h2><p class="muted small"><span class="${d.dirty || !d.id ? 'dg-unsaved' : ''}">${state}</span>${errors ? ` · <span class="dg-problems">${plural(errors, 'problem')}</span>` : ''}</p></div>
          ${d.id ? '<div class="segmented" role="group" aria-label="Show it as"><button aria-pressed="true">Diagram</button><button data-action="dg-list" aria-pressed="false">List</button></div>' : ''}
          <button class="btn" data-action="dg-use" ${d.id && !d.dirty && !errors ? '' : 'disabled title="Save it first"'}>${icon('play')}Try it on a task</button>
          <button class="btn primary" data-action="dg-save" ${d.steps.length && (d.dirty || !d.id) && !errors ? '' : 'disabled'} title="${!d.steps.length ? 'Add a step first: an empty scenario writes nothing' : errors ? 'Fix the problems under the diagram first' : 'Write it to .claudestrator/config.yaml (Ctrl+S)'}">Save</button>
        </div>`
      );
      patch('dg-undo', (['undo', 'redo'] as const).map((k) => `<button class="icon-btn" data-action="dg-${k}" aria-label="${k === 'undo' ? 'Undo' : 'Redo'}" title="${k === 'undo' ? 'Undo (Ctrl+Z)' : 'Redo (Ctrl+Shift+Z)'}" ${this[k].length ? '' : 'disabled'}>${icon(k)}</button>`).join(''));
    },
    renderFlow() {
      patch('dg-flow', flowHtml(this.draft()));
      const flow = $('.dg-flow');
      if (flow) flow.style.zoom = String(this.zoom);
      patch('dg-zoom', `${Math.round(this.zoom * 100)}%`);
      patch('dg-route', routeHtml(this.draft()));
      turnWires();
    },
    renderSide() {
      const d = this.draft();
      // Only looked at, the scenario itself is in the head: the panel comes with what you click.
      $('.dg-layout')?.classList.toggle('side-none', Boolean(d.readonly) && this.sel.kind === 'scenario');
      // A disabled fieldset: every field and button in it only shows.
      patch('dg-side', d.readonly ? `<button class="icon-btn dg-side-x" data-action="dg-deselect" aria-label="Close">${icon('x')}</button><fieldset class="dg-view-side" disabled>${sideHtml(d)}</fieldset>` : sideHtml(d));
    },
    /**
     * Applies a change to the draft and draws it; the right column only when `side` (typing there keeps it), the route
     * asked of the host again only when `route` (a name or a text changes no route).
     */
    change(fn, { side = true, route = true } = {}) {
      const d = this.draft();
      if (d.readonly) return;
      // Typing in one field is one change.
      const typed = side || route ? '' : (document.activeElement as HTMLElement | null)?.dataset.input ?? '';
      if (!typed || typed !== lastTyped) this.undo.push(JSON.stringify(d));
      lastTyped = typed;
      this.redo = [];
      fn(d);
      d.dirty = true;
      persist();
      this.renderHead();
      this.renderFlow();
      if (side) this.renderSide();
      if (!route) return;
      debounce('dg-preview', async () => {
        await refreshPreview();
        this.renderHead();
        this.renderFlow();
        this.renderSide();
      }, 120);
    },
    async step(from) {
      const was = this[from].pop();
      if (was === undefined || this.draft().readonly) return;
      const now = this.draft();
      this[from === 'undo' ? 'redo' : 'undo'].push(JSON.stringify(now));
      const back = JSON.parse(was) as DiagramDraft;
      // Saved in between, it has its id, and config.yaml has another version than this one.
      S.ui.diagram = { ...back, id: now.id, dirty: back.dirty || !now.dirty };
      lastTyped = '';
      this.sel = { kind: 'scenario' };
      persist();
      await refreshPreview();
      this.render();
    },
    async save() {
      const d = this.draft();
      if (d.readonly || !d.steps.length || problems(d).length) return false;
      const intake = d.intake.model || d.intake.effort ? d.intake : undefined;
      const r = await attempt('saveScenario', { id: d.id || undefined, label: d.label, description: d.description || undefined, agents: d.steps, intake });
      if (!r) return false;
      d.id = r.id;
      d.dirty = false;
      S.ui.scDraft = null;
      S.route = { name: 'scenario-diagram', scenario: r.id };
      persist();
      toast(`${d.label} saved`, 'ok');
      await this.load();
      return true;
    },
    actions: {
      'dg-select': (el) => select({ kind: 'step', i: Number(el.dataset.i) }),
      'dg-undo': () => v().step('undo'),
      'dg-redo': () => v().step('redo'),
      'dg-start': () => select({ kind: 'start' }),
      'dg-deselect': () => select({ kind: 'scenario' }),
      'dg-add': (el) => {
        const view = v();
        // The toolbar's Agent: the last arrow of the main chain, before Finish.
        const n = view.draft().steps.length;
        const i = Number(el.dataset.i) < 0 ? finishEdge(n) : Number(el.dataset.i);
        view.adding = view.adding === i ? null : i;
        view.addMode = el.dataset.kind === 'parallel' || el.dataset.kind === 'branch' ? el.dataset.kind : 'agent';
        view.query = '';
        view.renderFlow();
        $('.dg-menu')?.scrollIntoView({ block: 'nearest' });
        $<HTMLInputElement>('.dg-menu input')?.focus();
      },
      'dg-mode-parallel': () => setMode('parallel'),
      'dg-mode-branch': () => setMode('branch'),
      'dg-insert': (el) => {
        const ctx = edgeCtx(Number(el.dataset.i));
        if (!ctx) return;
        insertAt(ctx, el.dataset.name);
      },
      'dg-create': (el) => {
        const ctx = edgeCtx(Number(el.dataset.i)) ?? { at: v().draft().steps.length };
        v().adding = null;
        v().renderFlow();
        select({ kind: 'create', ...ctx });
        $<HTMLInputElement>('#dg-na-name')?.focus();
      },
      'dg-create-save': async () => {
        const sel = v().sel;
        if (sel.kind !== 'create') return;
        const val = (id: string) => $<HTMLInputElement | HTMLSelectElement>(`#${id}`)?.value.trim() ?? '';
        const name = val('dg-na-name');
        const ok = await attempt('newAgent', { name, base: val('dg-na-base') || undefined, description: val('dg-na-desc') || undefined, standalone: true }, null);
        if (!ok) return;
        await v().load();
        const { kind: _k, ...ctx } = sel;
        insertAt({ ...ctx, at: Math.min(ctx.at, v().draft().steps.length) }, name);
        toast(`${name} created and added. Write its instructions in the file that opened; save the scenario to keep the step.`, 'ok');
      },
      'dg-approve': (el) => select({ kind: 'approve', i: Number(el.dataset.i) }),
      // From an arrow's menu: after the step before it; from the toolbar: after the step selected, else the last one.
      'dg-approve-add': (el) => {
        const view = v();
        const d = view.draft();
        const sel = view.sel;
        const ctx: EdgeCtx | undefined = Number(el.dataset.i) >= 0 ? edgeCtx(Number(el.dataset.i)) : sel.kind === 'step' ? { at: sel.i + 1, ...(d.steps[sel.i]!.when && { when: d.steps[sel.i]!.when }) } : { at: d.steps.length };
        if (!ctx) return;
        // A step of a Parallel or the Loop: You approve goes after its block, on the block's last step.
        let at = ctx.at;
        const prev = d.steps[at - 1];
        if (prev && !ctx.when && (prev.parallel !== undefined || prev.loop)) at = blockEnd(d.steps, d.steps.findIndex((x) => (prev.loop ? Boolean(x.loop) : x.parallel === prev.parallel)), false);
        const why = approveWhy(d, { at, ...(ctx.when && { when: ctx.when }) });
        if (why) return toast(why, 'warn');
        view.adding = null;
        view.change((dd) => void (dd.steps[at - 1]!.approve = {}));
        select({ kind: 'approve', i: at - 1 });
        $<HTMLInputElement>('[data-input="dg-approve-text"]')?.focus();
      },
      'dg-approve-remove': (el) => {
        const i = Number(el.dataset.i);
        v().change((d) => void delete d.steps[i]!.approve);
        select({ kind: 'step', i });
      },
      'dg-block': (el) => {
        const type = el.dataset.kind;
        if (type === 'parallel' || type === 'branch' || type === 'loop') select({ kind: 'block', type, i: Number(el.dataset.i) });
      },
      // The loop the outputs make becomes the scenario's own, to change.
      'dg-loop-on': () => {
        const view = v();
        const p = view.preview?.pipeline;
        const loop = p?.reviewLoop;
        if (view.draft().steps.some((st) => st.loop)) return select({ kind: 'block', type: 'loop', i: view.draft().steps.findIndex((st) => st.loop) });
        if (!p || !loop) return toast('A Loop needs an agent that changes code and a reviewer after it', 'warn');
        const d = view.draft();
        const from = d.steps.findIndex((st) => st.name === p.stages[loop.restartAt]?.agent);
        const to = d.steps.findIndex((st) => st.name === p.stages[loop.end]?.agent);
        if (from === -1 || to < from) return;
        view.adding = null;
        view.change((dd) => dd.steps.forEach((st, k) => k >= from && k <= to && (st.loop = {})));
        select({ kind: 'block', type: 'loop', i: from });
      },
      'dg-unblock': (el) => {
        const i = Number(el.dataset.i);
        const d = v().draft();
        const st = d.steps[i];
        if (!st) return;
        const kind = el.dataset.kind;
        const inBlock = (x: ScenarioStep) => (kind === 'parallel' ? x.parallel === st.parallel : kind === 'branch' ? sameWhen(x.when, st.when) : Boolean(x.loop));
        v().change((dd) => {
          dd.steps = dd.steps.map((x) => {
            if (!inBlock(x)) return x;
            const { parallel, when, loop, ...rest } = x;
            return { ...rest, ...(kind !== 'parallel' && parallel !== undefined && { parallel }), ...(kind !== 'branch' && when && { when }), ...(kind !== 'loop' && loop && { loop }) };
          });
        });
        select({ kind: 'step', i });
      },
      'dg-take-out': (el) => {
        const i = Number(el.dataset.i);
        const d = v().draft();
        const st = d.steps[i];
        if (!st) return;
        // Out of its innermost block only (a Parallel in a Loop stays in the Loop), to right after that block.
        const kind = st.parallel !== undefined ? 'parallel' : st.when ? 'branch' : 'loop';
        const inBlock = (x: ScenarioStep) => (kind === 'parallel' ? x.parallel === st.parallel : kind === 'branch' ? sameWhen(x.when, st.when) : Boolean(x.loop));
        const last = d.steps.reduce((n, x, k) => (inBlock(x) ? k : n), i);
        const { parallel, when, loop, approve, ...rest } = st;
        // A Parallel's or the Loop's You approve stays with the block, on the step that ends it now.
        const ofBlock = kind !== 'branch';
        const out: ScenarioStep = { ...rest, ...(kind !== 'parallel' && parallel !== undefined && { parallel }), ...(kind !== 'branch' && when && { when }), ...(kind !== 'loop' && loop && { loop }), ...(approve && !ofBlock && { approve }) };
        v().change((dd) => {
          dd.steps.splice(i, 1);
          const end = dd.steps.reduce((n, x, k) => (inBlock(x) ? k : n), -1);
          if (approve && ofBlock && end !== -1 && !dd.steps[end]!.approve) dd.steps[end] = { ...dd.steps[end]!, approve };
          dd.steps.splice(last, 0, out);
        });
        select({ kind: 'step', i: last });
      },
      'dg-other-arm': (el) => {
        const i = Number(el.dataset.i);
        v().change((d) => {
          const st = d.steps[i]!;
          const { else: was, ...w } = st.when!;
          const moved: ScenarioStep = { ...st, when: was ? w : { ...w, else: true } };
          // Then-steps before the otherwise-steps.
          d.steps.splice(i, 1);
          let k = d.steps.findIndex((x) => sameWhen(x.when, w));
          const arm = d.steps.map((x, n) => [x, n] as const).filter(([x]) => sameWhen(x.when, w));
          k = was ? (arm.find(([x]) => x.when!.else)?.[1] ?? (k === -1 ? i : arm[arm.length - 1]![1] + 1)) : arm.length ? arm[arm.length - 1]![1] + 1 : i;
          d.steps.splice(k, 0, moved);
        });
        select({ kind: 'scenario' });
      },
      'dg-remove': (el) => removeStep(Number(el.dataset.i)),
      'dg-edit-agent': () => leaveTo({ name: 'agents' }),
      'dg-settings': () => leaveTo({ name: 'mcp', section: 'atlassian' }),
      'dg-open-editor': async () => {
        const view = v();
        const sel = view.sel;
        if (sel.kind !== 'step') return;
        const st = view.draft().steps[sel.i];
        if (!st) return;
        // The file belongs to a saved step: the scenario is saved first.
        if ((view.draft().dirty || !view.draft().id) && !(await view.save())) return;
        const id = view.draft().id;
        if (id && (await attempt('editStepInstructions', { scenario: id, agent: st.name }, null))) await view.load();
      },
      'dg-save': () => v().save(),
      'dg-use': () => {
        const d = v().draft();
        if (!d.id) return;
        S.draft.scenario = d.id;
        persist();
        go({ name: 'home', compose: '' });
      },
      'dg-list': () => {
        const d = v().draft();
        S.ui.scEdit = d.id;
        S.ui.scForm = 'list';
        leaveTo({ name: 'scenarios' });
      },
      'dg-back': () => {
        S.ui.scEdit = v().draft().id ?? S.ui.scEdit ?? null;
        leaveTo({ name: 'scenarios' });
      },
      'dg-side-toggle': () => {
        S.ui.dgSideCollapsed = !S.ui.dgSideCollapsed;
        persist();
        sideShown(!S.ui.dgSideCollapsed);
      },
      'dg-zoom': (el) => setZoom(ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, ZOOMS.indexOf(v().zoom) + Number(el.dataset.level)))] ?? 1),
      'dg-fit': () => {
        const canvas = $('.dg-canvas');
        const flow = $('.dg-flow');
        if (!canvas || !flow) return;
        // Smaller, it also has fewer rows: each zoom is tried as it would be drawn.
        const fits = [...ZOOMS].reverse().find((z) => {
          if (z > 1) return false;
          flow.style.zoom = String(z);
          return canvas.scrollHeight <= canvas.clientHeight;
        });
        setZoom(fits ?? ZOOMS[0]!);
      },
    },
    inputs: {
      'dg-label': (el) => v().change((d) => void (d.label = el.value), { side: false, route: false }),
      'dg-desc': (el) => v().change((d) => void (d.description = el.value), { side: false, route: false }),
      'dg-approve-text': (el) =>
        v().change((d) => {
          const st = d.steps[Number(el.dataset.i)];
          if (st) st.approve = el.value.trim() ? { text: el.value.trim() } : {};
        }, { side: false, route: false }),
      'dg-query': (el) => {
        v().query = el.value;
        v().renderFlow();
      },
      'dg-instructions': (el) => {
        const sel = v().sel;
        if (sel.kind === 'step') v().change((d) => void (d.steps[sel.i]!.instructions = el.value), { side: false, route: false });
      },
    },
    changes: {
      'dg-agent': (el) => {
        const sel = v().sel;
        if (sel.kind !== 'step') return;
        // A new agent for the step keeps what the step says; its file was named for the old agent, so its text is kept.
        v().change((d) => {
          const st = d.steps[sel.i]!;
          const { instructionsFile: _f, ...rest } = st;
          d.steps[sel.i] = { ...rest, name: el.value };
        });
      },
      'dg-branch-on': (el) => editBranch(Number(el.dataset.i), () => {
        const out = agentOf(el.value)?.output ?? '';
        const first = (CONDITIONS[out] ?? [])[0];
        const cond = first ? conditionOf(first[0]) : null;
        return cond ? { on: el.value, if: cond } : null;
      }),
      'dg-branch-if': (el) => editBranch(Number(el.dataset.i), (w) => {
        const cond = conditionOf(el.value);
        return cond ? { on: w.on, if: cond } : null;
      }),
      'dg-loop-rounds': (el) =>
        editLoop((r) => {
          const n = Number(el.value);
          const { rounds: _rounds, ...rest } = r;
          return n ? { ...rest, rounds: n } : rest;
        }),
      // A limit of one severity: '' counts it not at all. The others keep what the Loop had (no blocker or major when it set none).
      'dg-loop-until': (el) =>
        editLoop((r) => {
          const sev = el.dataset.sev as Severity;
          const until = { ...(r.until || { blocker: 0, major: 0 }) };
          if (el.value === '') delete until[sev];
          else until[sev] = Number(el.value);
          return { ...r, until };
        }),
      // What a fix round fixes: at least one severity stays ticked.
      'dg-loop-fix': (el) =>
        editLoop((r) => {
          const sev = el.dataset.sev as Severity;
          const had = r.fix || ['blocker', 'major'];
          const fix = (['blocker', 'major', 'minor'] as const).filter((s) => (s === sev ? el.checked : had.includes(s)));
          if (fix.length) return { ...r, fix };
          el.checked = true;
          return r;
        }),
      'dg-model': (el) => stepField('model', el.value),
      'dg-effort': (el) => stepField('effort', el.value),
      'dg-intake-model': (el) =>
        v().change((d) => {
          const { model: _m, ...rest } = d.intake;
          d.intake = el.value ? { ...rest, model: el.value } : rest;
        }),
      'dg-intake-effort': (el) =>
        v().change((d) => {
          const { effort: _e, ...rest } = d.intake;
          const e = asEffort(el.value);
          d.intake = e ? { ...rest, effort: e } : rest;
        }),
    },
  };

  /** The field the last change was typed in, '' for any other change. */
  let lastTyped = '';

  /** A wire at the end of a row turns down to the next one. */
  function turnWires() {
    for (const wire of $$('.dg-flow :is(.dg-edge, .dg-wire)')) {
      const next = wire.nextElementSibling;
      wire.classList.toggle('turn', next instanceof HTMLElement && next.offsetTop > wire.offsetTop + wire.offsetHeight);
    }
  }
  const resized = new ResizeObserver(() => turnWires());

  /**
   * A scenario to look at: your own or a library's as config.yaml has it, a built-in one by its agents in their order
   * (the pipeline for Deliver). Turned-off agents are drawn as turned off.
   */
  function viewOf(c: DgConfig, id: string): DiagramDraft {
    const own = fromConfig(c, id);
    if (own) return { ...own, readonly: true };
    const names = id === 'deliver' ? c.config.pipeline : (c.config.scenarios[id] ?? []);
    const x = scInfo(id);
    return { id, label: x.label, description: x.hint || '', steps: names.map((name) => ({ name })), intake: {}, dirty: false, readonly: true };
  }

  async function refreshPreview() {
    const d = v().draft();
    const agents = d.steps.map((st) => ({ name: st.name, ...(st.parallel !== undefined && { parallel: st.parallel }), ...(st.when && { when: st.when }), ...(st.loop && { loop: st.loop }), ...(st.approve && { approve: st.approve }) }));
    v().preview = await call('previewScenario', { agents }).catch(() => null);
  }


  function setMode(mode: 'parallel' | 'branch') {
    v().addMode = mode;
    v().query = '';
    v().renderFlow();
    $<HTMLInputElement>('.dg-menu input')?.focus();
  }

  /** Adds `name` on an arrow: in the arrow's blocks, or as the first of a new Parallel or Branch the menu opened. */
  function insertAt(ctx: EdgeCtx, name: string) {
    const view = v();
    const mode = view.addMode;
    view.adding = null;
    view.addMode = 'agent';
    view.change((d) => {
      let place = ctx;
      if (mode === 'parallel') place = { at: ctx.at, parallel: newParallel(d.steps), ...(ctx.loop && { loop: ctx.loop }) };
      if (mode === 'branch') {
        const when = defaultWhen(d.steps, ctx.at);
        if (when) place = { at: ctx.at, when };
      }
      d.steps.splice(ctx.at, 0, placed({ name }, place));
    }, { side: false });
    select({ kind: 'step', i: ctx.at });
  }

  /** Sets the condition of the branch `i` is in, on each of its steps; `fn` returning null changes nothing. */
  function editBranch(i: number, fn: (w: StepWhen) => StepWhen | null) {
    const was = v().draft().steps[i]?.when;
    if (!was) return;
    const next = fn(was);
    if (!next) return;
    v().change((d) => d.steps.forEach((st) => sameWhen(st.when, was) && (st.when = { ...next, ...(st.when!.else && { else: true as const }) })));
  }

  /** Sets the rule of the scenario's Loop (rounds, limits, what it fixes) on each of its steps. */
  function editLoop(fn: (r: LoopRule) => LoopRule) {
    v().change((d) => d.steps.forEach((st) => st.loop && (st.loop = fn({ ...st.loop }))));
  }

  /**
   * Shows or hides the right column; hidden, the canvas takes its width. The choice is kept for every diagram, and the
   * toggle beside Fit says which it does.
   */
  function sideShown(shown: boolean) {
    $('.dg-layout')?.classList.toggle('side-collapsed', !shown);
    const label = shown ? 'Hide the side panel' : 'Show the side panel';
    const btn = $('[data-action="dg-side-toggle"]');
    if (btn) {
      btn.setAttribute('aria-label', label);
      btn.setAttribute('aria-expanded', String(shown));
      btn.dataset.tip = label;
    }
    patch('dg-side-toggle', icon('sidebar-right'));
  }

  function select(sel: DgSelection) {
    const view = v();
    // What is picked on the canvas shows in the right column: a hidden one comes back for it.
    if (S.ui.dgSideCollapsed && sel.kind !== 'scenario') {
      S.ui.dgSideCollapsed = false;
      persist();
      sideShown(true);
    }
    view.sel = sel;
    view.renderFlow();
    view.renderSide();
  }

  function stepField(field: 'model' | 'effort', value: string) {
    const sel = v().sel;
    if (sel.kind !== 'step') return;
    v().change((d) => {
      const st = d.steps[sel.i]!;
      const { model, effort, ...rest } = st;
      const next: ScenarioStep = { ...rest, ...(model && { model }), ...(effort && { effort }) };
      if (field === 'model') {
        delete next.model;
        if (value) next.model = value;
      } else {
        delete next.effort;
        const e = asEffort(value);
        if (e) next.effort = e;
      }
      d.steps[sel.i] = next;
    });
  }

  function removeStep(i: number) {
    const view = v();
    const st = view.draft().steps[i];
    if (!st || view.draft().readonly) return;
    view.change((d) => d.steps.splice(i, 1), { side: false });
    const n = view.draft().steps.length;
    select(n ? { kind: 'step', i: Math.min(i, n - 1) } : { kind: 'scenario' });
    toast(`${st.name} removed from the diagram; Save to keep it so`, 'info');
  }

  /** Leaves the diagram; unsaved changes are kept for when it opens again, and said so. */
  function leaveTo(route: Route) {
    const d = v().draft();
    if (d.dirty && d.steps.length) toast(`${d.label}: changes not saved. They are kept here until you open another diagram.`, 'warn', { label: 'Back to it', run: () => go({ name: 'scenario-diagram', ...(d.id && { scenario: d.id }) }) });
    go(route);
  }

  function setZoom(z: number) {
    v().zoom = z;
    v().renderFlow();
  }

  // ---------- keys, dragging and panning ----------

  // A click outside the add menu closes it (the shell takes its class off; this forgets it).
  document.addEventListener('click', (e) => {
    const view = v();
    if (!here() || view.adding === null || (e.target instanceof Element && e.target.closest('.dg-add-wrap, [data-action="dg-add"]'))) return;
    view.adding = null;
  });

  const here = () => S.route.name === 'scenario-diagram';
  const typing = (t: EventTarget | null) => t instanceof HTMLElement && t.matches('input, textarea, select, [contenteditable]');

  document.addEventListener('keydown', (e) => {
    if (!here()) return;
    const view = v();
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      void view.save();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && !typing(e.target)) {
      e.preventDefault();
      void view.step(e.shiftKey ? 'redo' : 'undo');
      return;
    }
    if (e.key === 'Escape') {
      if (view.adding !== null) {
        view.adding = null;
        view.renderFlow();
      } else if (!typing(e.target)) select({ kind: 'scenario' });
      return;
    }
    if (typing(e.target)) return;
    const n = view.draft().steps.length;
    const sel = view.sel;
    const at = sel.kind === 'step' ? sel.i : sel.kind === 'start' ? -1 : null;
    const forward = e.key === 'ArrowDown' || e.key === 'ArrowRight';
    if (forward || e.key === 'ArrowUp' || e.key === 'ArrowLeft') {
      e.preventDefault();
      const next = at === null ? -1 : Math.max(-1, Math.min(n - 1, at + (forward ? 1 : -1)));
      select(next === -1 ? { kind: 'start' } : { kind: 'step', i: next });
      $<HTMLElement>(next === -1 ? '.dg-start' : `.dg-step[data-i="${next}"]`)?.focus();
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && sel.kind === 'step') {
      e.preventDefault();
      removeStep(sel.i);
    }
  });

  let dragFrom: number | null = null;
  /** What is dragged in from the bar under the canvas. */
  let dragTool: HTMLElement | null = null;
  const clearDrop = () => document.querySelectorAll('.dg-edge.drop').forEach((x) => x.classList.remove('drop'));
  document.addEventListener('dragstart', (e) => {
    const tool = e.target instanceof Element && here() ? e.target.closest<HTMLElement>('.dg-toolbar [data-tool]') : null;
    if (tool) {
      dragTool = tool;
      e.dataTransfer!.effectAllowed = 'copy';
      e.dataTransfer!.setData('text/plain', tool.dataset.tool ?? '');
      return;
    }
    const node = e.target instanceof Element ? e.target.closest<HTMLElement>('.dg-step[draggable="true"]') : null;
    if (!node || !here()) return;
    if (v().draft().readonly) return void e.preventDefault();
    dragFrom = Number(node.dataset.i);
    node.classList.add('dragging');
    e.dataTransfer!.effectAllowed = 'move';
    e.dataTransfer!.setData('text/plain', node.dataset.i ?? '');
  });
  document.addEventListener('dragend', () => {
    if (dragFrom === null && !dragTool) return;
    dragFrom = null;
    dragTool = null;
    clearDrop();
    document.querySelectorAll('.dg-step.dragging').forEach((x) => x.classList.remove('dragging'));
  });
  const edgeAt = (e: DragEvent) => ((dragFrom === null && !dragTool) || !(e.target instanceof Element) ? null : e.target.closest<HTMLElement>('.dg-edge'));
  document.addEventListener('dragover', (e) => {
    const edge = edgeAt(e);
    if (!edge) return;
    e.preventDefault();
    clearDrop();
    edge.classList.add('drop');
  });
  document.addEventListener('drop', (e) => {
    const edge = edgeAt(e);
    const from = dragFrom;
    if (edge && dragTool) {
      e.preventDefault();
      const tool = dragTool;
      dragTool = null;
      clearDrop();
      // What a click on it does at the end, on this wire.
      tool.dataset.i = edge.dataset.i;
      tool.click();
      tool.dataset.i = '-1';
      return;
    }
    if (!edge || from === null) return;
    e.preventDefault();
    dragFrom = null;
    clearDrop();
    const ctx = edgeCtx(Number(edge.dataset.i));
    if (!ctx) return;
    const d = v().draft();
    const src = d.steps[from]!;
    const moved = placed(src, ctx);
    // An arrow right above or below the step, in the same blocks, leaves it where it is.
    if ((ctx.at === from || ctx.at === from + 1) && JSON.stringify(moved) === JSON.stringify(src)) return v().renderFlow();
    const at = ctx.at > from ? ctx.at - 1 : ctx.at;
    // You approve after a Parallel or the Loop is the block's: it stays on the step that ends the block. Into one, a
    // step's own goes, as the block waits for you after its end.
    const block = blockOf(src);
    const { approve, ...bare } = moved;
    const keep = approve && !block && ctx.parallel === undefined && !ctx.loop;
    v().change((dd) => {
      dd.steps.splice(from, 1);
      dd.steps.splice(at, 0, keep ? moved : bare);
      const end = block ? dd.steps.reduce((n, x, k) => (block(x) ? k : n), -1) : -1;
      if (approve && end !== -1 && !dd.steps[end]!.approve) dd.steps[end] = { ...dd.steps[end]!, approve };
    }, { side: false });
    select({ kind: 'step', i: at });
  });

  // Dragging the canvas's background scrolls it; Ctrl or ⌘ with the wheel zooms.
  let pan: { x: number; y: number; left: number; top: number } | null = null;
  document.addEventListener('pointerdown', (e) => {
    const canvas = e.target instanceof HTMLElement && here() ? e.target.closest<HTMLElement>('.dg-canvas') : null;
    if (!canvas || (e.target instanceof HTMLElement && e.target.closest('.dg-node, .dg-edge, .dg-toolbar, .dg-zoom, .dg-first, .menu'))) return;
    pan = { x: e.clientX, y: e.clientY, left: canvas.scrollLeft, top: canvas.scrollTop };
    canvas.classList.add('panning');
  });
  document.addEventListener('pointermove', (e) => {
    const canvas = pan && $('.dg-canvas');
    if (!pan || !canvas) return;
    canvas.scrollLeft = pan.left - (e.clientX - pan.x);
    canvas.scrollTop = pan.top - (e.clientY - pan.y);
  });
  document.addEventListener('pointerup', () => {
    pan = null;
    $('.dg-canvas')?.classList.remove('panning');
  });
  document.addEventListener(
    'wheel',
    (e) => {
      if (!here() || !(e.ctrlKey || e.metaKey) || !(e.target instanceof Element) || !e.target.closest('.dg-canvas')) return;
      e.preventDefault();
      const z = v().zoom;
      setZoom(e.deltaY < 0 ? (ZOOMS.find((x) => x > z) ?? z) : ([...ZOOMS].reverse().find((x) => x < z) ?? z));
    },
    { passive: false }
  );
})();
