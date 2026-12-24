// Scenarios: the list of them, and beside it the one picked: its agents as chips to edit (its diagram is diagram.ts, with
// the list and the head from here), a new one's first agent, or the earlier versions of config.yaml. Registers `views.scenarios` on window.CS (app.js).

interface CustomDef {
  id: string;
  label: string;
  description: string | undefined;
  agents: ScenarioStep[];
}

/** What the head of a scenario offers beside its two forms. */
interface ScenarioHeadArgs {
  form: 'diagram' | 'list';
  /** No task can start with it as it is. */
  broken?: boolean;
}

/** The scenarios, and the one in `S.ui.scEdit` beside them. */
interface ScenariosView extends View {
  /** The libraries this project uses, for the page's own section. */
  libs: LibraryView[];
  /** The earlier versions of config.yaml, while their section is open. */
  versions: { project: Snapshot[]; user: Snapshot[] } | null;
  /** What restoring each would change, by `scope/name`, once you asked. */
  diffs: Record<string, DiffLine[]>;
  /** The column of scenarios, `sel` marked; the diagram's view shows it too. */
  listHtml(sel: string | null): string;
  headHtml(id: string, args: ScenarioHeadArgs): string;
  versionsHtml(): string;
  load(): Promise<void>;
  render(): void;
  draftHtml(): string;
  editorHtml(sc: string): string;
  customDef(id: string, change?: Partial<CustomDef>): CustomDef;
  saveCustom(def: CustomDef, done?: string): Promise<false | undefined>;
}

interface PartArgs {
  scope: 'project' | 'user';
  label: string;
  list: Snapshot[];
}

// Merged into the Views of globals.d.ts: the compiler sees `views.scenarios` as a ScenariosView.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
interface Views {
  scenarios: ScenariosView;
}

(function () {
  const { $, EFFORT_LEVELS, S, SCENARIO_INFO, agentAv, ago, attempt, call, esc, icon, libraryMove, loadOverview, modelChoices, okConfig, patch, pipeDragging, pipeRowHtml, scInfo, scRefresh, toast, views } = window.CS;

  /** Whether an agent with this output can join a pipeline of this scenario. */
  const fitsScenario = (output: string, sc: string) => (sc === 'deliver' ? output !== 'readiness' && output !== 'audit' : output === sc);

  /** Where a scenario comes from, and where a change to it is kept. */
  function originOf(id: string): { text: string; lib: string } {
    const source = okConfig()?.custom.find((x) => x.id === id)?.source;
    const lib = source?.startsWith('library:') ? source.slice('library:'.length) : '';
    if (lib) return { lib, text: `From the plugin ${lib}. Your changes stay in this workspace.` };
    if (!source || source === 'built-in') return { lib, text: 'Built in. Your changes stay in this workspace.' };
    return { lib, text: source === 'user' ? 'Yours, in all your projects.' : 'Yours, kept in this workspace.' };
  }

  /** What else a scenario can do: another place for it, or away with it (never Deliver). */
  function scenarioMenu(id: string, libs: LibraryView[]) {
    const x = scInfo(id);
    const move = okConfig()?.custom.find((sc) => sc.id === id)?.source === 'project' ? libraryMove('scenario', id, libs) : '';
    const remove = id === 'deliver' ? '' : `<button role="menuitem" class="danger" data-action="sc-delete" data-id="${esc(id)}">${icon('trash')}<span class="sc-text"><b>Delete</b><span class="muted small">${x.custom ? 'Its agents stay' : 'Out of the menu; it can be brought back here'}</span></span></button>`;
    if (!move && !remove) return '';
    return `<span class="menu-wrap"><button class="icon-btn" data-action="eff-menu" aria-haspopup="menu" aria-label="${esc(`More for ${x.label}`)}" title="More">${icon('dots')}</button><div class="menu sc-more-menu" role="menu">${move}${remove}</div></span>`;
  }

  views.scenarios = {
    libs: [],
    versions: null,
    diffs: {},
    async enter() {
      $('#view')!.innerHTML = '<div class="sc-split"><div class="sc-list" data-region="sc-list"></div><div class="sc-main" data-region="scenarios-page"></div></div>';
      await this.load();
    },
    async load() {
      const [, data, versions] = await Promise.all([loadOverview(), call('config'), S.ui.scVersions ? call('configSnapshots') : null]);
      this.libs = data.libraries;
      this.versions = versions;
      this.diffs = {};
      this.render();
    },
    listHtml(sel) {
      const c = okConfig();
      if (!c) return '';
      const item = (id: string) => {
        const x = scInfo(id);
        const lib = originOf(id).lib;
        const agents = views.home.scenarioAgents(id).filter((a) => a.enabled);
        return `<button class="sc-row ${id === sel ? 'on' : ''}" data-action="sc-open" data-id="${esc(id)}"${id === sel ? ' aria-current="true"' : ''}>
          <span class="sc-row-head">${icon(x.icon)}<b>${esc(x.label)}</b>${lib ? `<span class="sc-from">${esc(lib)}</span>` : ''}</span>
          <span class="sc-row-hint">${esc(x.hint)}</span>
          <span class="sc-row-agents">${agents.map((a) => `<span title="${esc(a.name)}">${agentAv(a)}</span>`).join('') || '<span class="muted small">no agents yet</span>'}</span>
        </button>`;
      };
      const removed = c.removedScenarios || [];
      return `<div class="sc-list-top"><h1>Scenarios</h1>
          <span class="menu-wrap"><button class="btn primary sm" data-action="eff-menu" aria-haspopup="menu">${icon('plus')}New</button>
            <div class="menu sc-new-menu" role="menu">
              <button role="menuitem" data-action="nav-diagram">${icon('branch')}<span class="sc-text"><b>Diagram</b><span class="muted small">Steps on a canvas: instructions per step, Parallel, Branch, Loop and You approve.</span></span></button>
              <button role="menuitem" data-action="sc-new">${icon('list')}<span class="sc-text"><b>List</b><span class="muted small">Agents in order, as chips. Approvals and the review loop are added from their outputs.</span></span></button>
            </div></span>
          <span class="menu-wrap"><button class="icon-btn" data-action="eff-menu" aria-haspopup="menu" aria-label="More" title="More">${icon('dots')}</button>
            <div class="menu" role="menu"><button role="menuitem" data-action="open-config">${icon('edit')}Open config.yaml</button><button role="menuitem" data-action="sc-versions" title="config.yaml as it was before the dashboard's last changes: see what changed, and go back">${icon('clock')}Earlier versions</button></div></span></div>
        ${views.home.scenarioIds().map(item).join('')}
        ${removed.length ? `<div class="sc-removed"><span class="muted small">Removed; click one to bring it back</span>${removed.map((r) => { const label = SCENARIO_INFO[r.id]?.label ?? r.label; return `<button class="btn ghost sm" data-action="sc-restore" data-id="${esc(r.id)}" data-label="${esc(label)}" title="${esc(SCENARIO_INFO[r.id]?.hint ?? r.description ?? '')}">${icon('refresh')}${esc(label)}</button>`; }).join('')}</div>` : ''}`;
    },
    headHtml(id, { form, broken = false }) {
      const x = scInfo(id);
      const tab = (f: 'diagram' | 'list', action: string, label: string) => `<button data-action="${action}" data-id="${esc(id)}" aria-pressed="${f === form}">${label}</button>`;
      const edit = x.custom
        ? `<button class="btn" data-action="nav-diagram" data-id="${esc(id)}">${icon('edit')}Edit</button>`
        : `<button class="btn" data-action="diagram-copy" data-id="${esc(id)}" title="${esc(`A new scenario with these steps; ${x.label} stays as it is`)}">${icon('edit')}Edit a copy</button>`;
      return `<div class="sc-head">
          <div class="grow"><h2>${esc(x.label)}</h2><p class="muted small">${esc(originOf(id).text)}</p></div>
          <div class="segmented" role="group" aria-label="Show it as">${tab('diagram', 'sc-view-diagram', 'Diagram')}${tab('list', 'sc-edit', 'List')}</div>
          ${form === 'diagram' ? edit : ''}
          <button class="btn" data-action="sc-use" data-id="${esc(id)}" ${broken ? 'disabled' : ''}>${icon('play')}Use in a new task</button>
          ${scenarioMenu(id, this.libs)}
        </div>`;
    },
    versionsHtml() {
      if (!S.ui.scVersions || !this.versions) return '';
      const v = this.versions;
      const line = (l: DiffLine) => (l.kind === 'gap' ? `<div class="dl muted">… ${esc(l.text)}</div>` : `<div class="dl ${l.kind === 'same' ? '' : l.kind}">${l.kind === 'del' ? '-' : l.kind === 'add' ? '+' : ' '} ${esc(l.text)}</div>`);
      const row = (scope: 'project' | 'user', s: Snapshot) => {
        const diff = this.diffs[`${scope}/${s.name}`];
        return `<div class="snap-row"><span class="snap-when" title="${esc(s.name)}">${esc(new Date(s.at).toLocaleString())}</span><span class="muted small">${esc(ago(s.at))}</span>
          <span class="grow"></span>
          <button class="btn sm ghost" data-action="snap-diff" data-scope="${scope}" data-name="${esc(s.name)}" aria-expanded="${diff ? 'true' : 'false'}">${icon('eye')}Changes</button>
          <button class="btn sm" data-action="snap-restore" data-scope="${scope}" data-name="${esc(s.name)}">${icon('refresh')}Restore</button></div>
          ${diff ? (diff.length ? `<div class="diff snap-diff">${diff.map(line).join('')}</div>` : '<p class="muted small">The same as the config is now.</p>') : ''}`;
      };
      const part = ({ scope, label, list }: PartArgs) => (list.length ? `<h4 class="sc-list-head">${label}</h4>${list.map((s) => row(scope, s)).join('')}` : '');
      const none = !v.project.length && !v.user.length;
      return `<section class="sc-versions">
          <div class="sc-head"><h2 class="grow">Earlier versions of config.yaml</h2><button class="icon-btn" data-action="sc-versions" aria-label="Close">${icon('x')}</button></div>
          <p class="muted small">Kept as the dashboard changes the config: the version before a change, at most one every 15 minutes, the last 48. <b>Changes</b> shows what restoring one would change in the config as it is now; <b>Restore</b> puts the whole file back, keeping the one it replaces as a version too. This project's are in <code>config-snapshots</code> of its tasks' folder (Settings → Workspace), yours in <code>~/.claudestrator/config-snapshots</code>.</p>
          ${none ? '<p class="muted">None yet: the first is kept with the next change made here.</p>' : `${part({ scope: 'project', label: "This project's", list: v.project })}${part({ scope: 'user', label: 'Yours (all your projects)', list: v.user })}`}
        </section>`;
    },
    refresh() {
      return this.load();
    },
    onConfig() {
      void this.load();
    },
    render() {
      const o = S.overview;
      if (!o || !o.root) return void patch('scenarios-page', `<div class="empty-state">${icon('folder', 'big')}<h2>Open a folder first</h2></div>`);
      const c = okConfig();
      if (!c) {
        const errors = o.config && !o.config.ok ? o.config.errors : [];
        return void patch('scenarios-page', `<h1>Scenarios</h1><div class="banner error">${icon('alert')}<div><b>The config has errors, so scenarios cannot be shown.</b><ul>${errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div><button class="btn sm" data-action="open-config">Open config.yaml</button></div>`);
      }
      // A chip being dragged keeps its row until it is dropped.
      if (pipeDragging('scenario')) return;
      const ids = views.home.scenarioIds();
      if (!S.ui.scEdit || !ids.includes(S.ui.scEdit)) S.ui.scEdit = ids[0] ?? null;
      const other = Boolean(S.ui.scDraft || S.ui.scVersions);
      const sel = other ? null : S.ui.scEdit;
      patch('sc-list', this.listHtml(sel));
      patch(
        'scenarios-page',
        S.ui.scVersions ? this.versionsHtml() : S.ui.scDraft ? `<div class="sc-draft">${this.draftHtml()}</div>` : sel ? `${this.headHtml(sel, { form: 'list' })}${this.editorHtml(sel)}` : ''
      );
    },
    draftHtml() {
      const d = S.ui.scDraft;
      const c = okConfig();
      if (!d || !c) return '';
      return `<div class="sc-head"><div class="grow"><h2>${esc(d.label)}</h2><p class="muted small">Not saved yet: it is saved to config.yaml when you add its first agent.</p></div>
            <button class="btn ghost" data-action="sc-draft-cancel">Cancel</button></div>
          <div class="pipe-editor sc-editor">
            <div class="sc-fields">
              <label class="field"><span>Name</span><input class="input" data-change="scd-label" value="${esc(d.label)}" maxlength="60" placeholder="e.g. Hotfix"></label>
              <label class="field"><span>Description <span class="muted">(optional, shown in the menu)</span></span><input class="input" data-change="scd-desc" value="${esc(d.description)}" placeholder="e.g. Code and a quick review, no plan"></label>
            </div>
            <p class="muted small">Add the first agent: agents that change code make it end with draft PRs, readiness or audit agents make it a read-only report.</p>
            ${pipeRowHtml('scenario-draft', { stages: [], choices: c.catalog, empty: 'No agents yet.' })}
          </div>`;
    },
    editorHtml(sc) {
      const c = okConfig();
      if (!c) return '';
      const own = c.custom.find((x) => x.id === sc);
      const stages: PipeStage[] = views.home.scenarioAgents(sc).map((a) => ({ agent: a.name, output: a.output, runs: a.runs, color: a.color, enabled: a.enabled, model: a.model, effort: a.effort, ownModel: a.ownModel, ownEffort: a.ownEffort }));
      // An empty custom scenario takes any agent; after the first one, only agents of the same kind.
      const kind = own ? own.kind : sc;
      const choices = c.catalog.filter((a) => (!kind || fitsScenario(a.output, kind)) && !stages.some((st) => st.agent === a.name));
      const warnings = sc === 'deliver' ? c.pipelineWarnings || [] : [];
      const models = modelChoices(S.overview!.defaults);
      // A custom scenario sets each agent's model and effort for itself; empty means the agent's own setting.
      const extras: ((st: PipeStage) => string) | null = own
        ? (st) => {
            const known = models.some(([m]) => m === st.model);
            const modelOpts = [`<option value="">agent's model${st.ownModel ? '' : ` (${esc(st.model)})`}</option>`, ...models.filter(([m]) => m !== 'inherit').map(([m, l]) => `<option value="${esc(m)}" ${st.ownModel && m === st.model ? 'selected' : ''}>${esc(l)}</option>`), ...(st.ownModel && !known ? [`<option value="${esc(st.model)}" selected>${esc(st.model)}</option>`] : [])].join('');
            const effortOpts = [`<option value="">agent's effort${st.ownEffort ? '' : st.effort ? ` (${esc(st.effort)})` : ''}</option>`, ...EFFORT_LEVELS.map((l) => `<option value="${l}" ${st.ownEffort && l === st.effort ? 'selected' : ''}>${l}</option>`)].join('');
            return `<span class="pipe-sets"><select class="pipe-set ${st.ownModel ? 'own' : ''}" data-change="sc-model" data-name="${esc(st.agent)}" title="Model of ${esc(st.agent)} in this scenario" aria-label="Model">${modelOpts}</select><select class="pipe-set ${st.ownEffort ? 'own' : ''}" data-change="sc-effort" data-name="${esc(st.agent)}" title="Effort of ${esc(st.agent)} in this scenario" aria-label="Effort">${effortOpts}</select></span>`;
          }
        : null;
      return `<div class="pipe-editor sc-editor">
          <p class="muted small">Drag to reorder, ${icon('x')} to remove, <b>Add agent</b> to add${own ? '; pick a model and effort per agent for this scenario only' : ''}; <b>per repo ⇄ all repos</b> switches whether a code or tests agent runs once per repo or once across them.</p>
          ${own ? `<div class="sc-fields">
            <label class="field"><span>Name</span><input class="input" data-change="sc-label" value="${esc(own.label)}" maxlength="60" placeholder="e.g. Hotfix"></label>
            <label class="field"><span>Description <span class="muted">(optional, shown in the menu)</span></span><input class="input" data-change="sc-desc" value="${esc(own.description || '')}" placeholder="e.g. Code and a quick review, no plan"></label>
          </div>
          <p class="muted small">${own.kind === 'readiness' || own.kind === 'audit' ? `Read-only: its agents write ${own.kind === 'audit' ? 'an audit' : 'a readiness'} report, nothing in your repos changes.` : own.kind ? 'Its agents change code: the task ends with commits and draft PRs, like Deliver.' : 'Add the first agent: agents that change code make it end with draft PRs, readiness or audit agents make it a read-only report.'}</p>` : ''}
          ${pipeRowHtml('scenario', { stages, choices, runsToggle: true, extras, empty: own ? 'No agents yet: add the first one.' : 'No agents: add one, or tasks of this kind cannot start.' })}
          ${warnings.length ? `<div class="pipe-warn">${warnings.map((w) => `<div>${icon('alert')}${esc(w)}</div>`).join('')}</div>` : ''}
        </div>`;
    },
    /** A custom scenario as saveScenario takes it, with `change` applied to one agent's step. */
    customDef(id, change = {}) {
      const own = ((okConfig()?.custom) || []).find((x) => x.id === id);
      if (!own) throw new Error(`No scenario ${id}`);
      const agents = views.home.scenarioAgents(id).map((a) => {
        const step: ScenarioStep = { name: a.name };
        if (a.ownModel) step.model = a.model;
        if (a.ownEffort && a.effort) step.effort = a.effort;
        if (a.instructions) step.instructions = a.instructions;
        if (a.instructionsFile) step.instructionsFile = a.instructionsFile;
        return step;
      });
      return { id, label: own.label, description: own.description, agents, intake: own.intake, ...change };
    },
    async saveCustom(def, done) {
      if ((await attempt('saveScenario', def)) === undefined) return false;
      await loadOverview();
      scRefresh();
      if (done) toast(done, 'ok');
    },
  };
})();
