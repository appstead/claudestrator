// Scenarios: the scenarios as tiles, the one being edited in a panel over them, the libraries this project uses and
// the earlier versions of config.yaml. Registers `views.scenarios` on window.CS (app.js).

interface CustomDef {
  id: string;
  label: string;
  description: string | undefined;
  agents: ScenarioStep[];
}

/** The scenarios as tiles; the one in `S.ui.scEdit` (Edit as list in its menu) in a panel over them, with its editor. */
interface ScenariosView extends View {
  /** The libraries this project uses, for the page's own section. */
  libs: LibraryView[];
  /** The earlier versions of config.yaml, while their section is open. */
  versions: { project: Snapshot[]; user: Snapshot[] } | null;
  /** What restoring each would change, by `scope/name`, once you asked. */
  diffs: Record<string, DiffLine[]>;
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
  const { $, EFFORT_LEVELS, S, SCENARIO_INFO, agentColor, ago, attempt, call, esc, icon, libraryMove, loadOverview, modelChoices, okConfig, patch, pipeDragging, pipeRowHtml, plural, scInfo, scRefresh, toast, views } = window.CS;

  /** Whether an agent with this output can join a pipeline of this scenario. */
  const fitsScenario = (output: string, sc: string) => (sc === 'deliver' ? output !== 'readiness' && output !== 'audit' : output === sc);

  /**
   * A scenario's ⋮ menu: its diagram to look at; with `list`, its agents to edit as chips in the panel over the tiles;
   * as a diagram to edit (your own and a library's; a built-in one as a copy, which leaves it as it is); with `use`, a
   * new task with it; with `remove`, Delete (never Deliver's).
   */
  function scenarioMenu(id: string, { use = false, list = false, remove = false }: { use?: boolean; list?: boolean; remove?: boolean } = {}) {
    const x = scInfo(id);
    const edit = x.custom
      ? `<button role="menuitem" data-action="nav-diagram" data-id="${esc(id)}">${icon('edit')}<span class="sc-text"><b>Edit as diagram</b><span class="muted small">Its steps on a canvas, with instructions per step</span></span></button>`
      : `<button role="menuitem" data-action="diagram-copy" data-id="${esc(id)}">${icon('edit')}<span class="sc-text"><b>Edit a copy as diagram</b><span class="muted small">${esc(`A new scenario with these steps; ${x.label} stays as it is`)}</span></span></button>`;
    return `<span class="menu-wrap sc-more"><button class="icon-btn" data-action="eff-menu" aria-haspopup="menu" aria-label="${esc(`More for ${x.label}`)}" title="More">${icon('kebab')}</button>
      <div class="menu sc-more-menu" role="menu">
        <button role="menuitem" data-action="sc-view-diagram" data-id="${esc(id)}">${icon('eye')}<span class="sc-text"><b>View as diagram</b><span class="muted small">Its steps, blocks and approvals on a canvas, to look at</span></span></button>
        ${list ? `<button role="menuitem" data-action="sc-edit" data-id="${esc(id)}">${icon('list')}<span class="sc-text"><b>Edit as list</b><span class="muted small">Its agents in order as chips, with their models and effort</span></span></button>` : ''}
        ${edit}
        ${use ? `<button role="menuitem" data-action="sc-use" data-id="${esc(id)}">${icon('play')}<span class="sc-text"><b>Use in a new task</b></span></button>` : ''}
        ${remove && id !== 'deliver' ? `<button role="menuitem" class="danger" data-action="sc-delete" data-id="${esc(id)}">${icon('trash')}<span class="sc-text"><b>Delete</b><span class="muted small">${x.custom ? 'Its agents stay' : 'Out of the menu; it can be brought back here'}</span></span></button>` : ''}
      </div></span>`;
  }

  views.scenarios = {
    libs: [],
    versions: null,
    diffs: {},
    async enter() {
      $('#view')!.innerHTML = '<div class="page scenarios-page" data-region="scenarios-page"></div>';
      await this.load();
    },
    async load() {
      const [, data, versions] = await Promise.all([loadOverview(), call('config'), S.ui.scVersions ? call('configSnapshots') : null]);
      this.libs = data.libraries;
      this.versions = versions;
      this.diffs = {};
      this.render();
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
      return `<section class="card sc-versions">
          <div class="row"><h3 class="grow">${icon('clock')}Earlier versions of config.yaml</h3><button class="icon-btn" data-action="sc-versions" aria-label="Close">${icon('x')}</button></div>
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
        return void patch('scenarios-page', `<h1>${icon('wand')}Scenarios</h1><div class="banner error">${icon('alert')}<div><b>The config has errors, so scenarios cannot be shown.</b><ul>${errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div><button class="btn sm" data-action="open-config">Open config.yaml</button></div>`);
      }
      // A chip being dragged keeps its row until it is dropped.
      if (pipeDragging('scenario')) return;
      const origin = (id: string) => {
        const own = c.custom.find((x) => x.id === id);
        if (!own || own.source === 'built-in') return '<span class="chip small" title="Comes with Claudestrator">built-in</span>';
        const lib = own.source && own.source.startsWith('library:') ? own.source.slice('library:'.length) : '';
        return lib ? `<span class="chip small lib-chip" title="${esc(`From the plugin ${lib}`)}">${icon('folder')}${esc(lib)}</span>` : '<span class="chip small" title="Defined in this project\'s or your own config.yaml">yours</span>';
      };
      const ids = views.home.scenarioIds();
      // The panel over the tiles: a scenario's agents to edit (Edit as list in its menu), or a new one's first agent.
      if (S.ui.scEdit && !ids.includes(S.ui.scEdit)) S.ui.scEdit = null;
      const sel = S.ui.scDraft ? null : S.ui.scEdit ?? null;
      const tile = (id: string) => {
        const x = scInfo(id);
        const agents = views.home.scenarioAgents(id).filter((a) => a.enabled);
        const on = id === sel;
        return `<div class="sc-tile ${on ? 'selected' : ''}"${on ? ' aria-current="true"' : ''}>
          <div class="sc-tile-head">${icon(x.icon)}<b>${esc(x.label)}</b>${origin(id)}</div>
          <span class="muted small sc-tile-hint">${esc(x.hint)}</span>
          <span class="sc-entry-agents">${agents.length ? agents.map((a) => `<span class="${agentColor(a.color)}" title="${esc(a.name)}"><span class="adot"></span></span>`).join('') : ''}<span class="muted small">${agents.length ? plural(agents.length, 'agent') : 'no agents yet'}</span></span>
          ${scenarioMenu(id, { use: true, list: true, remove: true })}
        </div>`;
      };
      const detail = (id: string) => {
        const x = scInfo(id);
        return `<div class="sc-detail-head">
            <span class="sc-card-icon">${icon(x.icon)}</span>
            <div class="sc-card-title"><h2>${esc(x.label)}</h2>${origin(id)}<span class="muted small">${esc(x.hint)}</span></div>
            <div class="sc-card-actions">
              <button class="btn sm" data-action="sc-use" data-id="${esc(id)}" title="Start a task with ${esc(x.label)}">${icon('play')}Use in a new task</button>
              ${c.custom.find((sc) => sc.id === id)?.source === 'project' ? libraryMove('scenario', id, this.libs) : ''}
              ${scenarioMenu(id, { remove: true })}
              <button class="icon-btn" data-action="sc-close" aria-label="Close" title="Close (Esc)">${icon('x')}</button>
            </div>
          </div>
          ${this.editorHtml(id)}`;
      };
      const removed = c.removedScenarios || [];
      const panel = S.ui.scDraft ? this.draftHtml() : sel ? detail(sel) : '';
      patch(
        'scenarios-page',
        `<div class="page-head">
          <div><h1>${icon('wand')}Scenarios</h1>
          <p class="lead">What a task is for, and which agents do it in what order. Pick one in the task composer, or let your words pick it. ⋮ on a scenario shows it as a diagram and edits it.</p></div>
          <div class="row"><button class="btn ghost" data-action="open-config">${icon('edit')}config.yaml</button><button class="btn ghost" data-action="sc-versions" aria-expanded="${S.ui.scVersions ? 'true' : 'false'}" title="config.yaml as it was before the dashboard's last changes: see what changed, put one back">${icon('clock')}Earlier versions</button><button class="btn" data-action="backup-save" title="Save this project's agents, pipeline and scenarios to a file">${icon('download')}Save backup</button><button class="btn" data-action="backup-restore" title="Bring agents, pipeline and scenarios back from a backup file; ones with the same name are replaced">${icon('upload')}Restore</button><span class="menu-wrap split-btn"><button class="btn primary" data-action="sc-new">${icon('plus')}New scenario</button><button class="btn primary split-caret" data-action="eff-menu" aria-haspopup="menu" aria-label="New scenario as a list or a diagram">▾</button>
            <div class="menu sc-new-menu" role="menu">
              <button role="menuitem" data-action="sc-new">${icon('list')}<span class="sc-text"><b>List</b><span class="muted small">Agents in order, as chips. Approvals and the review loop are added from their outputs.</span></span></button>
              <button role="menuitem" data-action="nav-diagram">${icon('branch')}<span class="sc-text"><b>Diagram <span class="chip small">new</span></b><span class="muted small">Steps on a canvas: instructions per step, Parallel, Branch, Loop and You approve.</span></span></button>
            </div></span></div>
        </div>
        ${this.versionsHtml()}
        ${panel ? `<section class="card sc-detail sc-panel ${S.ui.scDraft ? 'sc-draft' : ''}">${panel}</section>` : ''}
        <div class="sc-tiles">${ids.map(tile).join('')}</div>
        ${removed.length ? `<div class="sc-removed"><h4 class="sc-list-head">Removed</h4>${removed.map((r) => { const label = SCENARIO_INFO[r.id]?.label ?? r.label; return `<button class="btn ghost sm" data-action="sc-restore" data-id="${esc(r.id)}" data-label="${esc(label)}" title="${esc(SCENARIO_INFO[r.id]?.hint ?? r.description ?? '')}">${icon('refresh')}Bring back ${esc(label)}</button>`; }).join('')}</div>` : ''}
        <p class="muted small">Saved to <code>.claudestrator/config.yaml</code>: new tasks run the new order, running tasks keep theirs (change those on the task screen). A change to a plugin's scenario is kept in this project's config; the plugin stays as it is. Plugins are added, turned off and removed on the <a data-action="nav" data-name="plugins">Plugins</a> page.</p>`
      );
    },
    draftHtml() {
      const d = S.ui.scDraft;
      const c = okConfig();
      if (!d || !c) return '';
      return `<div class="sc-detail-head">
            <span class="sc-card-icon">${icon('wand')}</span>
            <div class="sc-card-title"><h2>${esc(d.label)}</h2><span class="chip small">not saved yet</span><span class="muted small">It is saved to config.yaml when you add its first agent.</span></div>
            <div class="sc-card-actions"><button class="btn sm" data-action="sc-draft-cancel">${icon('x')}Cancel</button></div>
          </div>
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
