// Agents & pipeline, repos & checks, settings. Every change is written to .claudestrator/config.yaml
// (comments kept) and applies to the next agent run; tasks already running keep their frozen pipeline.

type ConfigOk = Extract<ConfigData, { ok: true }>;

interface AgentsView extends View {
  c: ConfigData | null;
  /** The agent whose settings you opened; null shows the first one's where there is room beside the list. */
  picked: string | null;
  /** The new agent's form, in the place of an agent's settings. */
  newOpen: boolean;
  load(): Promise<void>;
  render(): void;
  move(name: string, delta: number): Promise<void>;
  /** The pipeline as configured; empty while the config has errors. */
  pipeline(): string[];
  scenarioAgents(scenario: string): string[];
}

/** A repo being edited: what the form fields hold until Save. */
interface RepoDraft {
  name: string;
  path: string;
  role: string;
  baseBranch: string;
  /** The commands that ready a task's worktree, on one line. */
  setup: string;
  gates: GateConfig[];
}

interface ReposView extends View {
  r: ReposData | null;
  drafts: Record<string, RepoDraft>;
  results: Record<string, RepoGates>;
  picked: PickedRepos | null;
  /** Repos whose card is open (one with unsaved changes stays open); the first, until you open or close one. */
  open: Record<string, boolean> | null;
  /** The check whose command and conditions are being edited. */
  editing: { repo: string; i: number } | null;
  load(): Promise<void>;
  draft(name: string): RepoDraft;
  render(): void;
  isOpen(name: string): boolean;
  repoCard(x: RepoView): string;
  repoBody(x: RepoView): string;
  checkRow(x: RepoView, g: GateConfig, i: number): string;
}

interface SettingsView extends View {
  s: SettingsData | null;
  c: ConfigData | null;
  /** The skills Claudestrator brings for Claude Code, and where each is added. */
  k: SkillView[] | null;
  load(): Promise<void>;
  render(): void;
}

interface McpView extends View {
  m: McpData | null;
  /** For the Jira & Confluence section: the token and site (settings) and the allowed projects (config). */
  s: SettingsData | null;
  c: ConfigData | null;
  /** A server's details: `true` while they load, then the text. */
  details: Record<string, true | string>;
  load(refresh?: boolean): Promise<void>;
  render(): void;
  row(x: McpServerView, opts: { checking: boolean; hidden: boolean }): string;
  /** The agents that use a server, as a menu that gives it to one or takes it away. */
  agentsMenu(server: string): string;
}

/** Repos & checks → Sync: pull the default branch into the picked repos, then delete the branches it already holds. */
interface SyncView extends View {
  r: ReposData | null;
  run: SyncRun | null;
  /** What became of each branch a deletion was asked for, by its id. */
  deleted: Record<string, Deleted>;
  running: boolean;
  /** The delete button asked once: the second press deletes. */
  confirming: boolean;
  load(): Promise<void>;
  picked(): string[];
  pick(names: string[]): void;
  render(): void;
  results(run: SyncRun): string;
}

// Merges into `Views` of globals.d.ts, which is where the shell reads these screens.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
interface Views {
  agents: AgentsView;
  repos: ReposView;
  sync: SyncView;
  settings: SettingsView;
  mcp: McpView;
}

/** A row of Settings; `group`: it holds several controls, or buttons. */
interface SetRowArgs {
  title: string;
  sub?: string;
  control: string;
  group?: boolean;
}

interface LimitChoiceArgs {
  /** Where the config keeps it, with dots. */
  path: string;
  now: number | undefined;
  usual: readonly number[];
  text?: (n: number) => string;
  none?: string;
}

interface ServerPatchArgs {
  a: AgentView;
  server: string;
  on: boolean;
  all: string[];
}

/** A card of "Where work comes from": what it connects, how it is now, and its settings once opened. */
interface ConnectionArgs {
  key: string;
  glyph: string;
  name: string;
  state: string;
  connected: boolean;
  /** Buttons beside the one that opens the settings. */
  actions?: string;
  /** Its settings, drawn while it is open; none for one set up elsewhere. */
  body?: () => string;
}

(function () {
  const { call, attempt, save, errorsHtml, toast, icon, esc, $, $$, plural, warnTip, OUTPUT_INFO, SCENARIO_INFO, agentColor, agentAv, phoneMay, okConfig, go, views, patch, dropTyped, dur, fmtTokens, tilde, ago, EFFORT_LABEL, EFFORT_HINT, ALL_EFFORTS, modelChoices, libraryMove, S, persist, servicesWaitHtml } = window.CS;
  const REPORT_SCENARIOS = ['readiness', 'audit'];
  const ALL_OUTPUTS: Output[] = ['plan', 'code', 'tests', 'verdict', 'readiness', 'audit'];
  const asEffort = (v: string) => ALL_EFFORTS.find((e) => e === v);
  const asOutput = (v: string) => ALL_OUTPUTS.find((o) => o === v);
  const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
  /**
   * The desktop app has no editor around it: the folder Claudestrator works from is its own (the Claudestrator
   * directory), the repos it works on are its work directories, and secrets go to the system's keychain.
   */
  const DESKTOP = window.__csHost === 'desktop';
  const SECRET_STORE = DESKTOP ? 'your system keychain' : "VS Code's secret storage";

  const warningsHtml = (warnings: readonly string[] | undefined) => (warnings && warnings.length ? `<div class="page-warn">${warnTip(warnings)}</div>` : '');

  /** The items whose checkbox (its `data-i` is the item's index) is ticked. */
  function ticked<T extends object>(checkboxes: string, list: readonly T[]): T[] {
    return $$<HTMLInputElement>(checkboxes)
      .filter((c) => c.checked)
      .flatMap((c) => {
        const item = list[Number(c.dataset.i)];
        return item ? [item] : [];
      });
  }

  // ---------- agents ----------

  views.agents = {
    c: null,
    picked: null,
    newOpen: false,
    async enter() {
      $('#view')!.innerHTML = `<div class="split agents-page"><div class="split-main" data-region="agents"></div><aside class="split-side"><div class="split-body" data-region="agent-side"></div></aside></div>`;
      this.picked = null;
      this.newOpen = false;
      await this.load();
    },
    async load() {
      this.c = await call('config');
      this.render();
    },
    onConfig() {
      this.load();
    },
    refresh() {
      return window.CS.loadOverview();
    },
    pipeline() {
      const c = this.c;
      return c && c.ok ? c.config.pipeline : [];
    },
    scenarioAgents(scenario) {
      const c = this.c;
      return (c && c.ok && (c.config.scenarios || {})[scenario]) || [];
    },
    render() {
      const c = this.c;
      if (!c) return;
      if (!c.root) {
        patch('agents', '<div class="empty-state"><h2>Open a folder first</h2></div>');
        return;
      }
      if (!c.ok) {
        patch('agents', `<h1>Agents</h1>${errorsHtml(c.errors)}`);
        return;
      }
      const groups = agentGroups(c);
      const all = groups.flatMap((g) => g.agents);
      const picked = all.find((a) => a.name === this.picked);
      const shown = this.newOpen ? null : (picked ?? all[0] ?? null);
      const group = ({ title, sub, agents, order, missing }: AgentGroup) => `<section class="ag-group">
          <h3>${esc(title)}${sub ? `<span class="muted small">${sub}</span>` : ''}</h3>
          <div class="ag-list" ${order ? 'data-dropzone="pipeline"' : ''}>${agents.map((a) => agentRow({ a, on: a === shown, order: Boolean(order) })).join('')}</div>
          ${(missing ?? []).map((m) => `<p class="muted small">${icon('info')}${esc(m)}</p>`).join('')}
        </section>`;
      patch(
        'agents',
        `<div class="page-head"><h1>Agents</h1>
          <div class="row"><span class="menu-wrap"><button class="btn ghost" data-action="eff-menu">${icon('inbox')}Backup</button>
              <div class="menu"><button data-action="backup-save" title="Agents, their order and the scenarios, in a file">${icon('download')}Save a backup</button><button data-action="backup-restore" title="Bring agents, their order and the scenarios back from a backup file">${icon('upload')}Restore from a file</button></div></span>
            <button class="btn ghost" data-action="open-config">${icon('edit')}config.yaml</button><button class="btn primary" data-action="agent-new-open">${icon('plus')}New agent</button></div></div>
          ${warningsHtml(c.warnings)}
          ${groups.map(group).join('')}`
      );
      patch('agent-side', this.newOpen ? newAgentForm(c) : shown ? agentPanel(shown, c) : '');
      const side = $('.split-side')!;
      side.classList.toggle('open', this.newOpen || Boolean(picked));
      side.setAttribute('aria-label', this.newOpen ? 'New agent' : 'Agent settings');
    },
    async move(name, delta) {
      const list = [...this.pipeline()];
      const i = list.indexOf(name);
      const j = i + delta;
      if (i < 0 || j < 0 || j >= list.length) return;
      const a = list[i];
      const b = list[j];
      if (a === undefined || b === undefined) return;
      list[i] = b;
      list[j] = a;
      if (await save({ method: 'setPipeline', params: { pipeline: list }, ok: null })) this.load();
    },
    actions: {
      'agent-pick': (el) => {
        const v = views.agents;
        v.picked = el.dataset.name;
        v.newOpen = false;
        v.render();
        $('[data-region="agent-side"]')?.scrollTo(0, 0);
      },
      'agent-side-close': () => {
        const v = views.agents;
        v.picked = null;
        v.newOpen = false;
        v.render();
      },
      /** A choice of a row of them: the model, the effort, where it runs, the colour. An empty value is the default. */
      'agent-set': async (el) => {
        const { name, field, value } = el.dataset;
        if (el.getAttribute('aria-pressed') === 'true') return;
        const said = el.dataset.said || value;
        if (await save({ method: 'updateAgent', params: { name, patch: { [field]: value || null } }, ok: field === 'color' ? null : `${name}: ${said}` })) views.agents.load();
      },
      'agent-scenario': (el) => {
        S.ui.scEdit = el.dataset.id;
        S.ui.scDraft = null;
        void go({ name: 'scenarios' });
      },
      'agent-up': (el) => views.agents.move(el.dataset.name, -1),
      'agent-down': (el) => views.agents.move(el.dataset.name, 1),
      'agent-instructions': (el) => attempt('editInstructions', { name: el.dataset.name }),
      'agent-reset': async (el) => {
        await attempt('resetAgent', { name: el.dataset.name });
        views.agents.load();
      },
      'agent-remove': async (el) => {
        const list = views.agents.pipeline().filter((n) => n !== el.dataset.name);
        if (await save({ method: 'setPipeline', params: { pipeline: list }, ok: `${el.dataset.name} removed from the pipeline` })) views.agents.load();
      },
      'agent-add': async (el) => {
        const list = [...views.agents.pipeline(), el.dataset.name];
        if (await save({ method: 'setPipeline', params: { pipeline: list }, ok: `${el.dataset.name} added at the end` })) views.agents.load();
      },
      'agent-add-scenario': async (el) => {
        const sc = el.dataset.scenario;
        const list = [...views.agents.scenarioAgents(sc), el.dataset.name];
        if (await save({ method: 'setScenario', params: { scenario: sc, agents: list }, ok: `${el.dataset.name} added to ${SCENARIO_INFO[sc]!.label}` })) views.agents.load();
      },
      'agent-remove-scenario': async (el) => {
        const sc = el.dataset.scenario;
        const list = views.agents.scenarioAgents(sc).filter((n) => n !== el.dataset.name);
        if (await save({ method: 'setScenario', params: { scenario: sc, agents: list }, ok: `${el.dataset.name} removed from ${SCENARIO_INFO[sc]!.label}` })) views.agents.load();
      },
      'agent-new-open': () => {
        views.agents.newOpen = !views.agents.newOpen;
        views.agents.render();
        const f = $('#na-name');
        if (f) f.focus();
      },
      'agent-create': async () => {
        const v = (id: string) => $<HTMLInputElement | HTMLSelectElement>(`#${id}`)?.value.trim() ?? '';
        const ok = await save({ method: 'newAgent', params: { name: v('na-name'), base: v('na-base') || undefined, description: v('na-desc') || undefined, output: asOutput(v('na-output')), model: v('na-model') || undefined, effort: asEffort(v('na-effort')) }, ok: 'Agent created. Write its instructions in the file that opened.' });
        if (ok) {
          views.agents.newOpen = false;
          views.agents.load();
        }
      },
    },
    changes: {
      'agent-enabled': async (el) => {
        if (await save({ method: 'updateAgent', params: { name: el.dataset.name, patch: { enabled: el.checked } }, ok: `${el.dataset.name} ${el.checked ? 'on' : 'off'}` })) views.agents.load();
      },
      'agent-model': async (el) => {
        const model = el.value;
        if (model === '__custom') {
          const input = el.parentElement!.querySelector<HTMLInputElement>('.custom-model')!;
          input.hidden = false;
          input.focus();
          return;
        }
        if (await save({ method: 'updateAgent', params: { name: el.dataset.name, patch: { model } }, ok: `${el.dataset.name} uses ${model}` })) views.agents.load();
      },
      'agent-model-custom': async (el) => {
        if (el.value.trim() && (await save({ method: 'updateAgent', params: { name: el.dataset.name, patch: { model: el.value.trim() } } }))) views.agents.load();
      },
      'agent-mcp': async (el) => {
        if (await save({ method: 'updateAgent', params: { name: el.dataset.name, patch: { mcp: el.checked } }, ok: `${el.dataset.name}: ${el.checked ? 'MCP servers on' : 'no MCP servers'}` })) views.agents.load();
      },
      'agent-field': async (el) => {
        const field = el.dataset.field;
        const text = el.value.trim();
        if (field === 'description' && !text) return toast('An agent needs a description', 'warn');
        // A server's name may have spaces ("claude.ai Slack"): its list is split at commas only.
        const items = field === 'mcpServers' ? text.split(',').map((x) => x.trim()) : text.split(/[\s,]+/);
        const value = field === 'tools' || field === 'disallowedTools' || field === 'mcpServers' ? (text ? items.filter(Boolean) : null) : text;
        if (await save({ method: 'updateAgent', params: { name: el.dataset.name, patch: { [field]: value } } })) views.agents.load();
      },
      'na-base': (el) => {
        $('#na-output-row')!.hidden = Boolean(el.value);
      },
    },
  };

  // Drag and drop to reorder the pipeline.
  let dragName: string | null = null;
  const dragCard = (e: Event) => (e.target instanceof Element ? e.target.closest<HTMLElement>('.ag-row[draggable="true"]') : null);
  document.addEventListener('dragstart', (e) => {
    const card = dragCard(e);
    if (!card) return;
    dragName = card.dataset.name ?? null;
    card.classList.add('dragging');
    e.dataTransfer!.effectAllowed = 'move';
  });
  document.addEventListener('dragend', () => {
    dragName = null;
    $$('.ag-row').forEach((c) => c.classList.remove('dragging', 'drop-before', 'drop-after'));
  });
  document.addEventListener('dragover', (e) => {
    const card = dragCard(e);
    if (!card || !dragName) return;
    e.preventDefault();
    const r = card.getBoundingClientRect();
    const before = e.clientY < r.top + r.height / 2;
    $$('.ag-row').forEach((c) => c.classList.remove('drop-before', 'drop-after'));
    card.classList.add(before ? 'drop-before' : 'drop-after');
  });
  document.addEventListener('drop', async (e) => {
    const card = dragCard(e);
    if (!card || !dragName) return;
    e.preventDefault();
    const moved = dragName;
    const list = views.agents.pipeline().filter((n) => n !== moved);
    const r = card.getBoundingClientRect();
    const before = e.clientY < r.top + r.height / 2;
    let i = list.indexOf(card.dataset.name ?? '');
    if (!before) i += 1;
    list.splice(i, 0, moved);
    dragName = null;
    if (await save({ method: 'setPipeline', params: { pipeline: list }, ok: null })) views.agents.load();
  });

  /** The library whose definition counts (the last one listed among the layers), by its name; none for the project's own. */
  const libraryOf = (layers: string[] | undefined): string | undefined => (layers || []).filter((l) => l.startsWith('library:')).map((l) => l.slice('library:'.length)).pop();

  interface AgentGroup {
    title: string;
    /** Markup: what the agents of the group have in common. */
    sub: string;
    agents: AgentView[];
    /** The agents run in this order, which you change by dragging. */
    order?: true;
    /** The report scenarios that have no agent. */
    missing?: string[];
  }

  /** Every agent once: Deliver's in their order, the ones that report, the plugins', and the rest. */
  function agentGroups(c: ConfigOk): AgentGroup[] {
    const byName = new Map(c.agents.map((a) => [a.name, a]));
    const known = (names: readonly string[]) => names.flatMap((n) => byName.get(n) ?? []);
    const scenarios = c.config.scenarios || {};
    const reports = REPORT_SCENARIOS.filter((sc) => !(c.config.removedScenarios || []).includes(sc));
    const taken = new Set<string>();
    const take = (agents: AgentView[]) => agents.filter((a) => !taken.has(a.name) && taken.add(a.name));
    const deliver = take(known(c.config.pipeline));
    const look = take(known([...new Set(Object.values(scenarios).flat())]));
    const rest = take(c.agents);
    const groups: AgentGroup[] = [
      { title: 'Deliver a task', sub: 'they play in this order', agents: deliver, order: true },
      { title: 'Look, change nothing', sub: 'they end with a report', agents: look, missing: reports.filter((sc) => !known(scenarios[sc] || []).length).map((sc) => `${SCENARIO_INFO[sc]!.label} has no agent: add one that writes a ${OUTPUT_INFO[sc]!.label} report.`) },
      { title: 'From your plugins', sub: '', agents: rest.filter((a) => libraryOf(a.layers)) },
      { title: 'Everyone else', sub: 'your <a data-action="nav" data-name="scenarios">scenarios</a> run them, or nothing does yet', agents: rest.filter((a) => !libraryOf(a.layers)) },
    ];
    return groups.filter((g) => g.agents.length || g.missing?.length);
  }

  /** What an agent runs with, as the CLI reported it: `Opus 5.6`, `high`. */
  const modelOf = (a: AgentView) => a.actual.modelName || a.model;

  function agentRow({ a, on, order }: { a: AgentView; on: boolean; order: boolean }) {
    const lib = libraryOf(a.layers);
    return `<article class="ag-row ${on ? 'on' : ''} ${a.enabled ? '' : 'off'}" data-name="${esc(a.name)}" draggable="${order && phoneMay('setPipeline')}">
      <button class="ag-open" data-action="agent-pick" data-name="${esc(a.name)}"${on ? ' aria-current="true"' : ''}${order ? ' title="Open its settings; drag it to another place in the order"' : ''}>
        ${agentAv(a, 'lg')}
        <span class="ag-text"><b>${esc(a.name)}</b><span class="ag-desc">${esc(a.description)}</span></span>
        <span class="ag-model">${esc(modelOf(a))}<br>${esc(lib ? `from ${lib}` : a.actual.effort || '')}</span>
      </button>
      <label class="switch" title="${a.enabled ? 'On: runs in every new task' : 'Off: skipped'}"><input type="checkbox" data-change="agent-enabled" data-name="${esc(a.name)}" aria-label="${esc(a.name)}" ${a.enabled ? 'checked' : ''}><span class="track"></span></label>
    </article>`;
  }

  interface ChoiceArgs {
    a: AgentView;
    field: 'model' | 'effort' | 'runs';
    label: string;
    /** `[value, label]`; an empty value is the default. */
    choices: [string, string][];
    value: string | null | undefined;
  }

  /** A setting of an agent as a row of choices; as words where the page may not change it (the phone). */
  function choiceRow({ a, field, label, choices, value }: ChoiceArgs) {
    if (!phoneMay('updateAgent')) return `<div>${esc(choices.find(([v]) => v === value)?.[1] ?? value ?? '')}</div>`;
    return `<div class="segmented" role="group" aria-label="${label}">${choices.map(([v, l]) => `<button data-action="agent-set" data-name="${esc(a.name)}" data-field="${field}" data-value="${esc(v)}" data-said="${esc(l)}" aria-pressed="${v === value}">${esc(l)}</button>`).join('')}</div>`;
  }

  /** The families by name in a row; the default, the pinned versions and an id of your own in a list under it. */
  function modelField(a: AgentView, defaults: DefaultsView | null) {
    const choices = modelChoices(defaults);
    const row = choices.filter(([v]) => /^[a-z]+$/.test(v) && v !== 'inherit').slice(0, 4);
    const inRow = row.some(([v]) => v === a.model);
    const rest = choices.filter((x) => !row.includes(x));
    if (!inRow && !rest.some(([v]) => v === a.model)) rest.push([a.model, a.model]);
    const select = `<select class="input sm side-more" data-change="agent-model" data-name="${esc(a.name)}" aria-label="Another model">${inRow ? '<option value="" selected>Another model…</option>' : ''}${rest.map(([v, l]) => `<option value="${esc(v)}" ${v === a.model ? 'selected' : ''}>${esc(l)}</option>`).join('')}<option value="__custom">A model by its id…</option></select><input class="input sm custom-model" hidden placeholder="claude-…" data-change="agent-model-custom" data-name="${esc(a.name)}" aria-label="Model id">`;
    return `<div class="side-label">Model</div>${choiceRow({ a, field: 'model', label: 'Model', choices: row, value: a.model })}${phoneMay('updateAgent') ? select : ''}`;
  }

  function effortField(a: AgentView, defaults: DefaultsView | null) {
    const act = a.actual;
    const supported = defaults ? (defaults.models.find((m) => m.model === act.model || m.value === a.model)?.efforts ?? []) : ALL_EFFORTS;
    if (!supported.length) return `<div class="side-label">Effort</div><p class="muted small">${esc(modelOf(a))} has no effort levels.</p>`;
    const levels = ALL_EFFORTS.filter((e) => supported.includes(e) || e === a.effort);
    const now = a.effort || act.defaultEffort || '';
    const hint = now ? `${EFFORT_LABEL[now] ?? now}: ${EFFORT_HINT[now] ?? ''}${a.effort ? '' : ', the default for this model'}.` : 'The default for this model.';
    const back = a.effort && phoneMay('updateAgent') ? ` <button class="link" data-action="agent-set" data-name="${esc(a.name)}" data-field="effort" data-value="" data-said="default effort">Use the default${act.defaultEffort ? `, ${esc(act.defaultEffort)}` : ''}</button>` : '';
    return `<div class="side-label">Effort</div>${choiceRow({ a, field: 'effort', label: 'Effort', choices: levels.map((e) => [e, e === 'xhigh' ? 'X-high' : EFFORT_LABEL[e] ?? e]), value: a.effort || act.defaultEffort })}<p class="muted small">${esc(hint)}${back}</p>`;
  }

  /** Per repo or once across all repos, for code and tests agents; the output's default is no setting. */
  function runsField(a: AgentView) {
    const def = a.output === 'code' ? 'per-repo' : 'all-repos';
    const now = a.runs || def;
    const choices: [string, string][] = [['per-repo', 'Once per repo'], ['all-repos', 'Once for all']];
    const hint = now === 'per-repo' ? 'A session in each repository of the plan.' : "One session with every repository of the plan: it sees all the changes and what they agree on.";
    return `<div class="side-label">Runs</div>${choiceRow({ a, field: 'runs', label: 'Runs', choices: choices.map(([v, l]) => [v === def ? '' : v, l]), value: now === def ? '' : now })}<p class="muted small">${esc(hint)}</p>`;
  }

  function toolsField(a: AgentView) {
    const never = a.disallowedTools ?? [];
    const pills = (a.tools?.length ? a.tools : ['Every tool']).map((t) => `<span class="pill">${esc(t)}</span>`);
    const mcp = a.mcp === false ? '' : `<span class="pill" title="${esc((a.mcpServers ?? []).join(', '))}">${icon('plug')}${a.mcpServers?.length ? plural(a.mcpServers.length, 'MCP server') : 'Every MCP server'}</span>`;
    return `<div class="side-label">May use</div><div class="pills">${pills.join('')}${mcp}</div>
      ${never.length ? `<p class="muted small">Never: ${esc(never.join(', '))}.</p>` : ''}
      <details class="side-fold" data-key="agent-tools"><summary>Change what it may use</summary>
        <label class="field"><span>Tools <span class="muted">(empty: every one)</span></span><input class="input mono" data-change="agent-field" data-field="tools" data-name="${esc(a.name)}" value="${esc((a.tools || []).join(', '))}" placeholder="Read, Edit, Write, Grep, Glob, Bash"></label>
        <label class="field"><span>Never</span><input class="input mono" data-change="agent-field" data-field="disallowedTools" data-name="${esc(a.name)}" value="${esc(never.join(', '))}" placeholder="WebFetch"></label>
        <label class="check-line" title="Every MCP server adds its tool list to each turn. Off: this agent sees none."><input type="checkbox" data-change="agent-mcp" data-name="${esc(a.name)}" ${a.mcp === false ? '' : 'checked'}><span>MCP servers <span class="muted">off for an agent that only works in the repository</span></span></label>
        ${a.mcp === false ? '' : `<label class="field"><span>Only these servers <span class="muted">(as Integrations names them; empty: every one)</span></span><input class="input mono" data-change="agent-field" data-field="mcpServers" data-name="${esc(a.name)}" value="${esc((a.mcpServers || []).join(', '))}" placeholder="Atlassian, Grafana"></label>`}
      </details>`;
  }

  /** The scenarios that run an agent: `[id, label]`. */
  function playsIn(a: AgentView, c: ConfigOk): [string, string][] {
    const reports = Object.entries(c.config.scenarios || {}).filter(([, names]) => names.includes(a.name)).map(([id]): [string, string] => [id, SCENARIO_INFO[id]?.label ?? id]);
    const own = (okConfig()?.custom ?? []).filter((x) => views.home.scenarioAgents(x.id).some((y) => y.name === a.name)).map((x): [string, string] => [x.id, x.label]);
    const deliver: [string, string][] = c.config.pipeline.includes(a.name) ? [['deliver', SCENARIO_INFO.deliver!.label]] : [];
    return [...new Map([...deliver, ...reports, ...own])];
  }

  const AGENT_COLORS = ['blue', 'green', 'yellow', 'orange', 'red', 'pink', 'purple', 'cyan'];

  /** An agent's settings, beside the list. */
  function agentPanel(a: AgentView, c: ConfigOk) {
    const name = esc(a.name);
    const info = OUTPUT_INFO[a.output] || { label: a.output, hint: '' };
    const order = c.config.pipeline;
    const at = order.indexOf(a.name);
    const lib = libraryOf(a.layers);
    const own = (a.layers || []).includes('project');
    const lineage = a.lineage ?? [];
    const plays = playsIn(a, c);
    const reports = REPORT_SCENARIOS.filter((sc) => (c.config.scenarios?.[sc] ?? []).includes(a.name));
    const report = REPORT_SCENARIOS.includes(a.output);
    const menu = [
      at > 0 ? `<button data-action="agent-up" data-name="${name}">${icon('up')}Earlier in Deliver</button>` : '',
      at !== -1 && at < order.length - 1 ? `<button data-action="agent-down" data-name="${name}">${icon('down')}Later in Deliver</button>` : '',
      at === -1 && !report ? `<button data-action="agent-add" data-name="${name}">${icon('plus')}Add to Deliver</button>` : '',
      report && !reports.includes(a.output) ? `<button data-action="agent-add-scenario" data-scenario="${a.output}" data-name="${name}">${icon('plus')}Add to ${esc(SCENARIO_INFO[a.output]!.label)}</button>` : '',
      a.overridden ? `<button data-action="agent-reset" data-name="${name}">${icon('refresh')}Reset to its defaults</button>` : '',
      at !== -1 ? `<button class="danger" data-action="agent-remove" data-name="${name}">${icon('x')}Remove from Deliver</button>` : '',
      ...reports.map((sc) => `<button class="danger" data-action="agent-remove-scenario" data-scenario="${sc}" data-name="${name}">${icon('x')}Remove from ${esc(SCENARIO_INFO[sc]!.label)}</button>`),
    ].join('');
    const from = [lib ? `from the plugin ${lib}${own ? ', changed here' : ''}` : a.overridden ? 'changed in this workspace' : '', lineage.length > 1 ? `based on ${lineage[lineage.length - 2]}` : ''].filter(Boolean).join(' · ');
    const text = a.instructionsPreview.trim();
    return `<div class="side-head">${agentAv(a, 'xl')}<div class="grow"><h2>${name}</h2><p class="muted small">${esc(info.hint)}</p></div>
        ${menu ? `<span class="menu-wrap"><button class="icon-btn" data-action="eff-menu" aria-label="More for ${name}" title="More">${icon('dots')}</button><div class="menu">${menu}</div></span>` : ''}
        <button class="icon-btn side-x" data-action="agent-side-close" aria-label="Close" title="Close">${icon('x')}</button></div>
      ${from ? `<p class="muted small side-from">${esc(from.charAt(0).toUpperCase() + from.slice(1))}</p>` : ''}
      ${modelField(a, c.defaults)}
      ${effortField(a, c.defaults)}
      ${a.output === 'code' || a.output === 'tests' ? runsField(a) : ''}
      <div class="side-label">Instructions<span class="grow"></span><button class="btn ghost sm" data-action="agent-instructions" data-name="${name}">${icon('edit')}Edit</button></div>
      <details class="side-text" data-key="agent-text"><summary title="Show all of it">${esc(text.slice(0, 220))}${text.length > 220 ? '…' : ''}</summary><pre class="code-pre">${esc(a.instructionsPreview)}${a.instructionsLength > a.instructionsPreview.length ? '\n…' : ''}</pre></details>
      ${toolsField(a)}
      ${plays.length ? `<div class="side-label">Plays in</div>${plays.map(([id, label]) => `<button class="side-link" data-action="agent-scenario" data-id="${esc(id)}">${icon(SCENARIO_INFO[id]?.icon ?? 'wand')}<span class="grow">${esc(label)}</span>${icon('chevron', 'chev')}</button>`).join('')}` : ''}
      <details class="side-fold" data-key="agent-more"><summary>Description, colour and sources</summary>
        <label class="field"><span>Description <span class="muted">(what the agent is for)</span></span><input class="input" data-change="agent-field" data-field="description" data-name="${name}" value="${esc(a.description)}"></label>
        <div class="field"><span>Colour</span><div class="ag-colors" role="group" aria-label="Colour">${AGENT_COLORS.map((x) => `<button class="${agentColor(x)}" data-action="agent-set" data-name="${name}" data-field="color" data-value="${x}" aria-pressed="${x === a.color}" aria-label="${x}" title="${x}"></button>`).join('')}</div></div>
        <div class="field"><span>Instructions come from</span><div class="sources">${a.instructionSources.map((x) => `<div class="mono small"><span class="chip small">${esc(x.mode)}</span> ${esc(x.source)}</div>`).join('') || '<span class="muted">nowhere</span>'}</div></div>
        ${own ? libraryMove('agent', a.name, c.libraries) : ''}
      </details>`;
  }

  function newAgentForm(c: ConfigOk) {
    return `<div class="side-head"><div class="grow"><h2>New agent</h2></div><button class="icon-btn" data-action="agent-side-close" aria-label="Close" title="Close">${icon('x')}</button></div>
      <p class="muted small">Most custom agents extend an existing one, e.g. a <i>security</i> reviewer that extends <i>reviewer</i> with extra checks. It is added right after the agent it extends; one based on <i>verifier</i> or <i>auditor</i> joins that scenario.</p>
      <div class="field-row two">
        <label class="field"><span>Name</span><input id="na-name" class="input mono" placeholder="security-reviewer" spellcheck="false"></label>
        <label class="field"><span>Based on</span><select id="na-base" class="input" data-change="na-base"><option value="">— nothing, write from scratch —</option>${c.agents.map((a) => `<option value="${esc(a.name)}" ${a.name === 'reviewer' ? 'selected' : ''}>${esc(a.name)} (${esc((OUTPUT_INFO[a.output] || { label: a.output }).label)})</option>`).join('')}</select></label>
      </div>
      <label class="field"><span>Description</span><input id="na-desc" class="input" placeholder="Reviews the diff for security problems only"></label>
      <div class="field-row two">
        <label class="field" id="na-output-row" hidden><span>Produces</span><select id="na-output" class="input">${ALL_OUTPUTS.map((o) => `<option value="${o}" ${o === 'verdict' ? 'selected' : ''}>${OUTPUT_INFO[o]!.label} — ${esc(OUTPUT_INFO[o]!.hint)}</option>`).join('')}</select></label>
        <label class="field"><span>Model</span><select id="na-model" class="input"><option value="">same as base</option>${modelChoices(c.defaults).map(([m, l]) => `<option value="${esc(m)}">${esc(l)}</option>`).join('')}</select></label>
        <label class="field"><span>Effort</span><select id="na-effort" class="input"><option value="">same as base</option>${ALL_EFFORTS.map((e) => `<option value="${e}">${EFFORT_LABEL[e]} — ${EFFORT_HINT[e]}</option>`).join('')}</select></label>
      </div>
      <div class="row end"><button class="btn ghost" data-action="agent-side-close">Cancel</button><button class="btn primary" data-action="agent-create">${icon('check')}Create and write its instructions</button></div>`;
  }

  // ---------- repos ----------

  const isRepoField = (f: string): f is 'name' | 'path' | 'role' | 'baseBranch' | 'setup' => f === 'name' || f === 'path' || f === 'role' || f === 'baseBranch' || f === 'setup';
  const isGateField = (f: string): f is 'name' | 'cmd' | 'when' | 'dir' => f === 'name' || f === 'cmd' || f === 'when' || f === 'dir';

  /** How long a check took, in words of its row. */
  const took = (ms: number) => (ms < 1000 ? 'under 1 s' : ms < 60000 ? `${Math.round(ms / 1000)} s` : dur(ms));

  /** What the config gets from a repo's form. The setup left as it was stays the list it is. */
  const layerOfDraft = (d: RepoDraft, x: RepoView) => ({
    path: d.path,
    role: d.role,
    baseBranch: d.baseBranch,
    gates: d.gates,
    worktreeSetup: d.setup === x.worktreeSetup.join(' && ') ? x.worktreeSetup : d.setup.trim() ? [d.setup.trim()] : [],
  });

  views.repos = {
    r: null,
    drafts: {},
    results: {},
    picked: null,
    open: null,
    editing: null,
    async enter() {
      $('#view')!.innerHTML = `<div class="page repos-page" data-region="repos"></div>`;
      this.drafts = {};
      this.results = {};
      this.open = null;
      this.editing = null;
      await this.load();
    },
    async load() {
      this.r = await call('repos');
      this.render();
    },
    onConfig() {
      if (!Object.keys(this.drafts).length) this.load();
    },
    refresh() {
      return window.CS.loadOverview();
    },
    draft(name) {
      const existing = this.drafts[name];
      if (existing) return existing;
      const repo = this.r?.repos.find((x) => x.name === name);
      if (!repo) throw new Error(`No repo ${name}`);
      const draft = { name: repo.name, path: repo.path, role: repo.role || '', baseBranch: repo.baseBranch, setup: repo.worktreeSetup.join(' && '), gates: repo.gates.map((g) => ({ ...g })) };
      this.drafts[name] = draft;
      return draft;
    },
    render() {
      const r = this.r;
      if (!r) return;
      if (!r.ok) {
        patch('repos', `<h1>${icon('repo')}Repos & checks</h1>${errorsHtml(r.errors)}`);
        return;
      }
      const hasMap = r.context.some((f) => /workspace\.md$/.test(f.file));
      patch(
        'repos',
        `<div class="page-head"><div><h1>Repos & checks</h1>
          <p class="lead">Agents may change these repositories and no others. After each change the checks run, and a red one goes back to the agent, up to the attempt limit in Settings.</p></div>
          <div class="row"><button class="btn ghost" data-action="open-config">${icon('edit')}config.yaml</button><button class="btn primary" data-action="repo-pick" title="Pick a repository, several, or a folder of repositories, anywhere on disk">${icon('plus')}Add a repository</button></div></div>
        ${this.picked ? pickedCard(this.picked) : ''}
        ${r.repos.length ? `<div class="rp-list">${r.repos.map((x) => this.repoCard(x)).join('')}</div>` : this.picked ? '' : `<div class="banner info">${icon('info')}<div>No repositories yet: add the first one, or pick from the ones found below. Agents have nothing to change until then.</div></div>`}
        ${r.detected.length ? `<section class="card detected"><h3>${icon('search')}Found in this workspace</h3>${r.detected.map((d, i) => `<label class="det-row"><input type="checkbox" class="det-check" data-i="${i}" checked><b>${esc(d.name)}</b><span class="muted mono small">${esc(d.path)}</span>${d.stack.map((s) => `<span class="chip small">${esc(s)}</span>`).join('')}<span class="muted small">${d.gates.length ? `checks: ${d.gates.map((g) => esc(g.name)).join(', ')}` : 'no checks found'}</span></label>`).join('')}<div class="row end"><button class="btn primary sm" data-action="repo-add-detected">${icon('plus')}Add selected</button></div></section>` : ''}
        <div class="rp-foot">
          <section><h2>What every agent reads first</h2>
            <p class="muted small">A short map of what each repository is and how they talk makes plans better and cheaper.</p>
            ${r.context.map((f) => `<div class="ctx-row">${icon(f.exists ? 'doc' : 'alert')}<a class="path mono" data-action="ctx-open" data-path="${esc(f.file)}">${esc(f.rel)}</a>${f.exists ? '' : '<span class="badge tone-error">missing</span>'}<span class="grow"></span>${f.tokens === undefined ? '' : `<span class="muted small" title="About as many tokens each agent reads it as">${fmtTokens(f.tokens)} tokens</span>`}<button class="icon-btn" data-action="ctx-remove" data-file="${esc(f.ref)}" title="Stop including" aria-label="Stop including ${esc(f.rel)}">${icon('x')}</button></div>`).join('')}
            <div class="row">${hasMap ? '' : `<button class="btn sm" data-action="ctx-map">${icon('wand')}Create workspace map</button>`}<button class="btn ghost sm" data-action="ctx-add">${icon('plus')}Add a file</button></div>
          </section>
          ${r.repos.length ? `<section><h2>Keep them in sync</h2>
            <p class="muted small">Pull every base branch at once, then delete the branches it already holds. Repositories with uncommitted work are left alone.</p>
            <button class="btn" data-action="nav" data-name="sync">${icon('refresh')}Sync ${plural(r.repos.length, 'repository', 'repositories')}</button>
          </section>` : ''}
        </div>`
      );
    },
    isOpen(name) {
      return Boolean(this.drafts[name] || (this.open ? this.open[name] : this.r?.repos[0]?.name === name));
    },
    /** A repo: what it is, its checkout and how its checks went; opened, its fields and its checks. */
    repoCard(x) {
      const st = x.status;
      const open = this.isOpen(x.name);
      const on = x.gates.filter((g) => g.enabled !== false);
      const red = on.filter((g) => x.lastRuns[g.name]?.status === 'fail').length;
      const green = on.length > 0 && on.every((g) => x.lastRuns[g.name]?.status === 'pass');
      const state = !st?.exists
        ? '<span class="badge tone-error">folder missing</span>'
        : !st.isRepo
          ? '<span class="badge tone-error">not a git repo</span>'
          : `<span class="chip small" title="${esc(st.last ? `Last commit: ${st.last}` : 'The branch checked out')}">${icon('branch')}${esc(st.branch || '?')}</span>${st.dirty ? `<span class="chip small tone-warn" title="In your checkout; a task's own worktree does not have them">${plural(st.dirty, 'uncommitted change')}</span>` : ''}${st.dirtyError ? `<span class="chip small tone-warn" title="${esc(st.dirtyError)}">git status failed</span>` : ''}${st.sync && st.sync.behind ? `<span class="chip small tone-warn" title="Against origin/${esc(x.baseBranch)}, as last fetched">${st.sync.behind} behind</span>` : ''}`;
      const count = !on.length ? 'No checks' : red ? `${red} of ${plural(on.length, 'check')} red` : plural(on.length, 'check');
      return `<section class="rp-card ${open ? 'open' : ''}">
        <button class="rp-head" data-action="repo-toggle" data-repo="${esc(x.name)}" aria-expanded="${open}">
          ${icon('repo')}<span class="rp-name"><b>${esc(x.name)}</b><span class="mono">${esc(tilde(st?.dir ?? x.path))}</span></span>
          <span class="rp-tags">${x.stack.map((s) => `<span class="chip small">${esc(s)}</span>`).join('')}${state}</span>
          <span class="rp-count ${red ? 'tone-error' : green ? 'tone-ok' : ''}" title="${red || green ? 'As they went the last time they ran' : ''}">${open && !red ? '' : count}</span>${icon('chevron')}
        </button>
        ${open ? this.repoBody(x) : ''}
      </section>`;
    },
    repoBody(x) {
      const d = this.drafts[x.name];
      const v = d || { ...x, setup: x.worktreeSetup.join(' && ') };
      const name = esc(x.name);
      const res = this.results[x.name];
      const field = (f: 'name' | 'path' | 'role' | 'baseBranch' | 'setup', label: string, more = '') =>
        `<label class="field rp-${f}"><span>${label}</span><input class="input ${f === 'role' || f === 'name' ? '' : 'mono'}" data-input="repo-field" data-repo="${name}" data-field="${f}" data-key="r-${f}-${name}" value="${esc(v[f] || '')}" spellcheck="${f === 'role'}" ${more}></label>`;
      const suggested = x.suggested.filter((g) => !v.gates.some((h) => h.name === g.name || h.cmd === g.cmd));
      return `<div class="rp-body">
        <div class="rp-fields">${field('role', 'Role', 'placeholder="What it is, for the planner: Public REST API"')}${field('baseBranch', 'Base branch')}${field('setup', 'Setup in a worktree', 'placeholder="npm ci" title="Runs in a task\'s new worktree before its first step"')}</div>
        ${v.gates.map((g, i) => this.checkRow(x, g, i)).join('')}
        ${v.gates.length ? '' : '<p class="rp-none muted small">No checks: agents get no automatic feedback in this repository.</p>'}
        <div class="rp-actions">
          <button class="btn ghost sm" data-action="gate-add" data-repo="${name}">${icon('plus')}Add a check</button>
          ${suggested.map((g) => `<button class="gate-chip" data-action="gate-suggest" data-repo="${name}" data-name="${esc(g.name)}" data-cmd="${esc(g.cmd)}" title="Found in the repository: ${esc(g.cmd)}">${icon('plus')}${esc(g.name)}<code>${esc(g.cmd)}</code></button>`).join('')}
          <span class="grow"></span>
          ${d ? `<button class="btn ghost sm" data-action="repo-cancel" data-repo="${name}">Cancel</button><button class="btn primary sm" data-action="repo-save" data-repo="${name}">${icon('check')}Save</button>` : `<button class="btn sm" data-action="repo-run" data-repo="${name}" ${x.gates.some((g) => g.enabled !== false) ? '' : 'disabled'}>${icon('play')}Run them now</button>`}
        </div>
        ${res && res.status !== 'pass' ? gateResults(res) : ''}
        ${x.services.length ? `<div class="rp-services"><b>Services</b><span class="muted small">They start outside the sandbox before the checks and stop after them; config.yaml names them (repos.${name}.services).</span>
          ${x.services.map((sv) => `<div class="svc-row"><code>${esc(sv.name)}</code><span class="mono small grow">${esc(sv.run)}</span><span class="chip small" title="${sv.from === 'user' ? 'Your own config: it runs as it is, unless the agents changed its files' : 'The project\'s config, which a commit can change: it runs once you approved it as it is'}">${sv.from === 'user' ? 'your config' : 'project config'}</span>${sv.state ? `<span class="badge ${sv.state === 'ready' ? 'tone-ok' : sv.state === 'failed' ? 'tone-error' : 'tone-warn'}">${sv.state}</span>` : ''}</div>`).join('')}
          ${x.servicesWaiting.length ? servicesWaitHtml(x.servicesWaiting, 'repo-approve-services', x.name) : ''}
        </div>` : ''}
        <details class="side-fold" data-key="repo-more-${name}"><summary>Its name and folder</summary>
          <div class="rp-fields">${field('name', 'Name')}${field('path', 'Folder', 'title="From the workspace, or an absolute path"')}
          <button class="btn ghost sm danger" data-action="repo-remove" data-repo="${name}">${icon('trash')}Remove it from the list</button></div>
        </details>
      </div>`;
    },
    /** A check: whether it runs, its command and its last run; edited, its fields. One without a name or a command is edited until it has both. */
    checkRow(x, g, i) {
      const at = `data-repo="${esc(x.name)}" data-i="${i}"`;
      if ((this.editing && this.editing.repo === x.name && this.editing.i === i) || !g.name || !g.cmd) {
        const input = (f: 'name' | 'cmd' | 'when' | 'dir', label: string, placeholder: string) =>
          `<label class="field rp-${f}"><span>${label}</span><input class="input sm ${f === 'name' ? '' : 'mono'}" data-input="gate-field" ${at} data-field="${f}" data-key="g-${esc(x.name)}-${i}-${f}" value="${esc(g[f] || '')}" placeholder="${placeholder}" spellcheck="false"></label>`;
        return `<div class="rp-check editing">${input('name', 'Name', 'lint')}${input('cmd', 'Command', 'npm run lint')}${input('when', 'Only if changed', 'src/')}${input('dir', 'In folder', '.')}<button class="icon-btn" data-action="gate-remove" ${at} title="Remove" aria-label="Remove the check ${esc(g.name)}">${icon('trash')}</button></div>`;
      }
      const on = g.enabled !== false;
      const last = x.lastRuns[g.name];
      const notes = [
        ...(!on ? ['off'] : last ? [`${last.status === 'fail' ? 'red, ' : ''}${took(last.ms)} last time`] : []),
        ...(g.when ? [`only if ${esc(g.when)} changed`] : []),
        ...(g.dir ? [`in ${esc(g.dir)}`] : []),
        ...(g.timeout ? [`${took(g.timeout * 1000)} at most`] : []),
      ];
      return `<div class="rp-check ${on ? '' : 'off'}">
        <label class="switch"><input type="checkbox" data-change="gate-on" ${at} aria-label="Run ${esc(g.name)}" ${on ? 'checked' : ''}><span class="track"></span></label>
        <b>${esc(g.name)}</b><code title="${esc(g.cmd)}">${esc(g.cmd)}</code>
        <span class="rp-last ${on && last && last.status === 'fail' ? 'tone-error' : ''}" title="${last ? esc(`Ran ${ago(last.at)}`) : ''}">${notes.join(', ')}</span>
        <button class="icon-btn" data-action="gate-edit" ${at} title="Edit" aria-label="Edit the check ${esc(g.name)}">${icon('edit')}</button>
      </div>`;
    },
    actions: {
      'gate-add': (el) => {
        const v = views.repos;
        const { gates } = v.draft(el.dataset.repo);
        gates.push({ name: '', cmd: '' });
        v.editing = { repo: el.dataset.repo, i: gates.length - 1 };
        v.render();
        $<HTMLInputElement>(`[data-key="g-${CSS.escape(el.dataset.repo)}-${gates.length - 1}-name"]`)?.focus();
      },
      'gate-edit': (el) => {
        views.repos.editing = { repo: el.dataset.repo, i: +el.dataset.i };
        views.repos.render();
        $<HTMLInputElement>(`[data-key="g-${CSS.escape(el.dataset.repo)}-${el.dataset.i}-cmd"]`)?.focus();
      },
      'gate-suggest': (el) => {
        views.repos.draft(el.dataset.repo).gates.push({ name: el.dataset.name, cmd: el.dataset.cmd });
        views.repos.render();
      },
      'gate-remove': (el) => {
        views.repos.draft(el.dataset.repo).gates.splice(+el.dataset.i, 1);
        views.repos.editing = null;
        views.repos.render();
      },
      'repo-cancel': (el) => {
        delete views.repos.drafts[el.dataset.repo];
        views.repos.editing = null;
        views.repos.render();
      },
      'repo-toggle': (el) => {
        const v = views.repos;
        const name = el.dataset.repo;
        // A form with unsaved changes stays open: Cancel or Save closes it.
        if (v.drafts[name]) return;
        const open = v.isOpen(name);
        v.open ??= Object.fromEntries((v.r?.repos ?? []).map((x) => [x.name, v.isOpen(x.name)]));
        v.open[name] = !open;
        if (v.editing?.repo === name) v.editing = null;
        v.render();
      },
      'repo-save': async (el) => {
        const v = views.repos;
        const old = el.dataset.repo;
        const d = v.drafts[old];
        const x = v.r?.repos.find((y) => y.name === old);
        if (!d || !x) return;
        if (d.name !== old && v.r?.repos.some((y) => y.name === d.name)) return toast(`There is a repository named ${d.name} already: pick another name`, 'warn');
        if (await save({ method: 'saveRepo', params: { name: d.name, oldName: old, layer: layerOfDraft(d, x) } })) {
          delete v.drafts[old];
          v.editing = null;
          // Its card stays open under the name it has now.
          v.open = { ...Object.fromEntries((v.r?.repos ?? []).map((y) => [y.name, v.isOpen(y.name)])), [d.name]: true };
          v.load();
        }
      },
      'repo-remove': async (el) => {
        await attempt('removeRepo', { name: el.dataset.repo });
        delete views.repos.drafts[el.dataset.repo];
        views.repos.load();
      },
      'repo-run': async (el) => {
        const label = el.innerHTML;
        el.disabled = true;
        el.innerHTML = '<span class="spinner xs"></span>Running…';
        const name = el.dataset.repo;
        let r = await attempt('runGates', { name });
        if (r && r.status === 'skipped' && /no changes/.test(r.summary)) r = await attempt('runGates', { name, force: true });
        // On a failure the page renders as before, which a patch skips: the button is put back here.
        el.disabled = false;
        el.innerHTML = label;
        if (r) views.repos.results[name] = r;
        // How each went, and the services that wait for your yes, are read again with the repos.
        if (r) await views.repos.load();
      },
      'repo-approve-services': async (el) => {
        const name = el.dataset.repo || '';
        if ((await attempt('approveServices', { taskId: `checks:${name}` })) === undefined) return;
        toast('Approved: the checks run again with the services', 'ok');
        const run = document.querySelector<HTMLButtonElement>(`[data-action="repo-run"][data-repo="${CSS.escape(name)}"]`);
        if (run) run.click();
        else await views.repos.load();
      },
      'repo-pick': async () => {
        const v = views.repos;
        const res = await attempt('pickRepos');
        if (!res) return;
        if (!res.repos.length) return toast(res.notRepos.length ? `No git repository in ${res.notRepos.join(', ')}` : 'All picked repos are already added', 'warn');
        v.picked = res;
        v.render();
        if (res.notRepos.length) toast(`Not a git repository: ${res.notRepos.join(', ')}`, 'warn');
      },
      'repo-add-picked': async () => {
        const v = views.repos;
        const chosen = ticked('.pick-check', v.picked ? v.picked.repos : []);
        if (!chosen.length) return;
        if (await save({ method: 'addDetected', params: { repos: chosen }, ok: `${plural(chosen.length, 'repo')} added` })) {
          v.picked = null;
          v.load();
        }
      },
      'repo-pick-cancel': () => {
        views.repos.picked = null;
        views.repos.render();
      },
      'repo-add-detected': async () => {
        const v = views.repos;
        const picked = ticked('.det-check', v.r ? v.r.detected : []);
        if (!picked.length) return;
        if (await save({ method: 'addDetected', params: { repos: picked }, ok: `${plural(picked.length, 'repo')} added` })) v.load();
      },
      'ctx-open': (el) => attempt('openFile', { file: el.dataset.path }),
      'ctx-remove': async (el) => {
        if (await save({ method: 'removeContext', params: { file: el.dataset.file }, ok: null })) views.repos.load();
      },
      'ctx-add': async () => {
        await attempt('addContext');
        views.repos.load();
      },
      'ctx-map': async () => {
        await attempt('createWorkspaceMap');
        views.repos.load();
      },
    },
    changes: {
      'gate-on': async (el) => {
        const v = views.repos;
        const { repo: name } = el.dataset;
        const x = v.r?.repos.find((y) => y.name === name);
        if (!x) return;
        const flip = (g: GateConfig): GateConfig => {
          const { enabled: _, ...rest } = g;
          return el.checked ? rest : { ...rest, enabled: false };
        };
        const draft = v.drafts[name];
        // With other changes not saved yet, it waits for Save with them.
        if (draft) {
          draft.gates = draft.gates.map((g, i) => (i === +el.dataset.i ? flip(g) : g));
          return v.render();
        }
        const d = v.draft(name);
        delete v.drafts[name];
        d.gates = d.gates.map((g, i) => (i === +el.dataset.i ? flip(g) : g));
        if (await save({ method: 'saveRepo', params: { name, oldName: name, layer: layerOfDraft(d, x) }, ok: null })) await v.load();
        else el.checked = !el.checked;
      },
    },
    inputs: {
      'repo-field': (el) => {
        const v = views.repos;
        const wasClean = !v.drafts[el.dataset.repo];
        const field = el.dataset.field;
        if (isRepoField(field)) v.draft(el.dataset.repo)[field] = el.value;
        if (wasClean) v.render();
      },
      'gate-field': (el) => {
        const v = views.repos;
        const wasClean = !v.drafts[el.dataset.repo];
        const field = el.dataset.field;
        const gate = v.draft(el.dataset.repo).gates[+el.dataset.i];
        if (gate && isGateField(field)) gate[field] = el.value;
        if (wasClean) v.render();
      },
    },
  };

  function pickedCard(p: PickedRepos) {
    return `<section class="card detected picked">
      <h3>${icon('folder')}Add ${plural(p.repos.length, 'repository', 'repositories')}</h3>
      ${p.repos.map((d, i) => `<label class="det-row"><input type="checkbox" class="pick-check" data-i="${i}" checked><b>${esc(d.name)}</b><span class="muted mono small" title="${esc(d.dir)}">${esc(d.outside ? tilde(d.dir) : d.path)}</span>${d.outside ? '<span class="chip small" title="Saved with its absolute path">outside the workspace</span>' : ''}${d.stack.map((s) => `<span class="chip small">${esc(s)}</span>`).join('')}<span class="muted small">${d.gates.length ? `checks: ${d.gates.map((g) => esc(g.name)).join(', ')}` : 'no checks found'}</span>${d.baseBranch ? `<span class="muted small">${icon('branch')}${esc(d.baseBranch)}</span>` : ''}</label>`).join('')}
      ${p.notRepos.length ? `<div class="muted small">${icon('info')}Not a git repository: ${p.notRepos.map(esc).join(', ')}</div>` : ''}
      <div class="row end"><button class="btn ghost sm" data-action="repo-pick-cancel">Cancel</button><button class="btn primary sm" data-action="repo-add-picked">${icon('plus')}Add selected</button></div>
    </section>`;
  }

  function gateResults(r: RepoGates) {
    return `<div class="gate-results g-${r.status}"><div class="g-head">${icon('beaker')}<b>${r.status === 'pass' ? 'All checks passed' : r.status === 'fail' ? 'Some checks failed' : 'Skipped'}</b>${r.results.map((x) => `<span class="gate-chip ${x.status === 'pass' ? 'on' : x.status === 'fail' ? 'bad' : ''}">${icon(x.status === 'pass' ? 'check' : x.status === 'fail' ? 'x' : 'chevron')}${esc(x.gate)}${x.ms !== undefined && x.ms >= 1000 ? `<span class="muted">${dur(x.ms)}</span>` : ''}</span>`).join('')}</div>${r.status !== 'pass' ? `<pre class="log small ${r.status === 'fail' ? 'error' : ''}">${esc(r.summary)}</pre>` : ''}</div>`;
  }

  /** "workspace" next to a field that this workspace's config.yaml sets (the user config or a default sets the rest). */
  function projectTag(c: ConfigData) {
    const layer = c.layer || {};
    const fromProject = (keyPath: string[]) => keyPath.reduce<unknown>((o, k) => (isRecord(o) ? o[k] : undefined), layer) !== undefined;
    return (keyPath: string[]) => (fromProject(keyPath) ? '<span class="chip small" title="Set in this workspace\'s config.yaml">workspace</span>' : '');
  }

  /** Whether an agent sees an MCP server, as its config says: none with `mcp: false`, else every one or the ones it names. */
  const seesServer = (a: AgentView, server: string): boolean => a.mcp !== false && (!a.mcpServers || a.mcpServers.includes(server));

  /**
   * The change to an agent that gives it a server (`on`) or takes it away. Taken from an agent that sees every one, it
   * keeps the others there are (`all`); the last one taken leaves it with no MCP servers.
   */
  function serverPatch({ a, server, on, all }: ServerPatchArgs): Record<string, unknown> {
    if (on) return a.mcp === false ? { mcp: true, mcpServers: [server] } : { mcpServers: [...(a.mcpServers || []), server] };
    const rest = (a.mcpServers || all).filter((x) => x !== server);
    return rest.length ? { mcpServers: rest } : { mcp: false, mcpServers: null };
  }

  /** Whether a card of the Integrations page is open: each is folded to its name and status until you open it. */
  const integrationOpen = (key: string): boolean => Boolean(S.ui.integrationsOpen && S.ui.integrationsOpen[key]);

  /** A card's form is saved: it shows what the settings hold now, and what was typed in it (a token) is forgotten. */
  async function savedCard(key: 'atlassian' | 'bitbucket'): Promise<void> {
    try {
      await views.mcp.load();
    } finally {
      dropTyped(`mcp:${key}:`);
    }
  }

  function connectionCard({ key, glyph, name, state, connected, actions = '', body }: ConnectionArgs) {
    const open = Boolean(body) && integrationOpen(key);
    const fold = body ? `<button class="btn ${connected || open ? 'ghost' : ''} sm" data-action="integ-fold" data-key="${key}" aria-expanded="${open}">${open ? 'Done' : connected ? 'Edit' : 'Connect'}</button>` : '';
    return `<section class="in-card ${open ? 'open' : ''}" id="sec-${key}">
      <div class="in-head"><span class="in-icon">${icon(glyph)}</span><div><h3>${esc(name)}</h3><span class="in-state ${connected ? 'on' : ''}">${esc(state)}</span></div></div>
      ${open ? `<div class="in-body">${body!()}</div>` : ''}
      <div class="in-actions">${actions}${fold}</div>
    </section>`;
  }

  /** GitHub: gh opens the pull requests, under the account it is signed in with. */
  function githubCard(h: HealthSummary) {
    const gh = h.checking ? null : h.gh;
    return connectionCard({
      key: 'github',
      glyph: 'pr',
      name: 'GitHub',
      connected: Boolean(gh?.ok),
      state: !gh ? 'Checking…' : gh.ok ? `gh${gh.account ? `, as ${gh.account}` : ''}` : gh.installed ? 'gh is not signed in' : 'gh is not installed',
      actions: !gh ? '' : gh.installed ? `<button class="btn sm" data-action="gh-account" title="Opens a terminal with gh">${gh.ok ? 'Switch account' : 'Sign in'}</button>` : '<a class="btn sm" data-href="https://cli.github.com">Get gh</a>',
    });
  }

  /** Bitbucket Cloud: the API token its repos' pull requests are opened with. */
  function bitbucketCard(s: SettingsData) {
    const b = s.bitbucket;
    return connectionCard({
      key: 'bitbucket',
      glyph: 'merge',
      name: 'Bitbucket',
      connected: b.connected,
      state: b.connected ? `API token of ${b.email || s.atlassian.email}` : 'Not connected',
      actions: b.connected ? '<button class="btn sm" data-action="bb-test">Test</button>' : '',
      body: () => `<p class="muted small">Needed only for repos on bitbucket.org. Bitbucket has no CLI like gh, so Claudestrator opens its pull requests over Bitbucket's API, with an Atlassian API token with Bitbucket's scopes (pull requests: read and write; repositories and your account: read). It is kept in ${SECRET_STORE}, and no agent gets it. Create one at <a data-href="https://id.atlassian.com/manage-profile/security/api-tokens">id.atlassian.com</a>.</p>
      <div class="field-row">
        <label class="field"><span>Email <span class="muted">empty = the Jira email</span></span><input id="bb-email" data-draft="mcp:bitbucket:email" class="input" value="${esc(b.email)}" placeholder="${esc(s.atlassian.email || 'you@acme.com')}"></label>
        <label class="field"><span>API token ${b.hasToken ? '<span class="badge tone-ok">saved</span>' : b.fromEnv ? '<span class="chip small">from env</span>' : ''}</span><input id="bb-token" data-draft="mcp:bitbucket:token" class="input mono" type="password" placeholder="${b.hasToken ? '•••••••• (leave empty to keep)' : 'paste the token'}"></label>
      </div>
      <div class="row"><button class="btn primary sm" data-action="bb-save">Save</button>${b.hasToken ? '<button class="btn ghost sm danger" data-action="bb-forget">Forget token</button>' : ''}</div>`,
    });
  }

  /** Jira and Confluence: how tickets are read, the API token, the projects tasks may come from. */
  function atlassianCard(s: SettingsData, c: ConfigData) {
    const cfg = c.ok ? c.config : null;
    const tag = projectTag(c);
    const a = s.atlassian;
    return connectionCard({
      key: 'atlassian',
      glyph: 'ticket',
      name: 'Jira and Confluence',
      connected: a.connected || Boolean(a.mcp),
      state: a.connected ? a.site : a.mcp ? `Through the MCP server “${a.mcp.server}”` : 'Not connected',
      actions: a.connected ? '<button class="btn sm" data-action="at-test">Test</button>' : '',
      body: () => `${!a.connected && a.mcp ? '<p class="small">Tickets are read through the MCP server, signed in with Claude Code. No token is needed: a short read-only agent reads each issue (a few cents).</p>' : ''}
      <p class="muted small">An API token${a.mcp ? ' (optional with MCP)' : ''} makes reading instant and free, and lets Claudestrator post Jira comments. It is kept in ${SECRET_STORE}. Create one at <a data-href="https://id.atlassian.com/manage-profile/security/api-tokens">id.atlassian.com</a>.</p>
      <div class="field-row three">
        <label class="field"><span>Site</span><input id="at-site" data-draft="mcp:atlassian:site" class="input mono" value="${esc(a.site)}" placeholder="acme.atlassian.net"></label>
        <label class="field"><span>Email</span><input id="at-email" data-draft="mcp:atlassian:email" class="input" value="${esc(a.email)}" placeholder="you@acme.com"></label>
        <label class="field"><span>API token ${a.hasToken ? '<span class="badge tone-ok">saved</span>' : a.fromEnv ? '<span class="chip small">from env</span>' : ''}</span><input id="at-token" data-draft="mcp:atlassian:token" class="input mono" type="password" placeholder="${a.hasToken ? '•••••••• (leave empty to keep)' : 'paste the token'}"></label>
      </div>
      <div class="row"><button class="btn primary sm" data-action="at-save">Save</button>${a.hasToken ? '<button class="btn ghost sm danger" data-action="at-forget">Forget token</button>' : ''}</div>
      <label class="field in-projects"><span>Allowed Jira projects ${tag(['jira', 'allowedProjects'])}<span class="muted">empty = any</span></span><input class="input mono" data-change="set-list" data-draft="mcp:atlassian:projects" data-path="jira.allowedProjects" value="${esc(cfg ? cfg.jira.allowedProjects.join(', ') : '')}" placeholder="CP, OPS"></label>
      ${cfg ? intakeFields(c, cfg.intake) : ''}`,
    });
  }

  /**
   * The model and effort of the agent that reads a ticket through MCP. Written only when they differ from haiku · low;
   * a scenario can set its own on the diagram's Ticket node.
   */
  function intakeFields(c: ConfigData, intake: { model: string; effort: string }) {
    const tag = projectTag(c);
    const models = modelChoices(c.ok ? c.defaults : null).filter(([m]) => m !== 'inherit');
    const known = models.some(([m]) => m === intake.model);
    const modelOpts = [...models.map(([m, l]) => `<option value="${esc(m)}" ${m === intake.model ? 'selected' : ''}>${esc(l)}${m === 'haiku' ? ' (default)' : ''}</option>`), ...(known ? [] : [`<option value="${esc(intake.model)}" selected>${esc(intake.model)}</option>`])].join('');
    const effortOpts = ALL_EFFORTS.map((e) => `<option value="${e}" ${e === intake.effort ? 'selected' : ''}>${esc(EFFORT_LABEL[e] || e)}${e === 'low' ? ' (default)' : ''}</option>`).join('');
    return `<h4 id="sec-reading">Reading tickets through MCP</h4>
      <p class="muted small">Text and the API token need no model. Over MCP a short agent reads each issue or page: haiku · low is enough for most tickets; a long Confluence spec reads better with sonnet. A scenario can set its own on its diagram's Ticket node.</p>
      <div class="field-row two">
        <label class="field"><span>Model ${tag(['intake', 'model'])}</span><select class="input" data-change="set-intake" data-path="intake.model" data-key="haiku">${modelOpts}</select></label>
        <label class="field"><span>Effort ${tag(['intake', 'effort'])}</span><select class="input" data-change="set-intake" data-path="intake.effort" data-key="low">${effortOpts}</select></label>
      </div>`;
  }

  // ---------- settings ----------

  interface ColourRowArgs {
    /** The setting it writes. */
    key: 'themeColor' | 'buttonColor';
    name: string;
    value: string;
    /** What the picker opens at while there is none. */
    start: string;
  }
  /** A colour setting: picked from the palette, or typed as RGB or hex. */
  const colourRow = ({ key, name, value, start }: ColourRowArgs) => `<div class="input-row colour-row">
    <input type="color" aria-label="Pick ${esc(name)}" title="Pick a colour" data-input="try-color" data-change="set-color" data-key="${key}" value="${esc(value || start)}">
    <input class="input mono" aria-label="${esc(name[0]!.toUpperCase() + name.slice(1))}, as RGB or hex" data-change="set-color" data-key="${key}" value="${esc(value ? rgbText(value) : '')}" placeholder="As above">
    ${value !== window.CS.LOOK[key] ? `<button class="btn ghost" data-action="reset-color" data-key="${key}">Reset</button>` : ''}
  </div>`;
  const rgbText = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ');

  /** The sections of Settings, in their order on the page: the list on its left jumps to them. */
  const SETTINGS_SECTIONS: readonly (readonly [string, string])[] = [
    ['look', 'Look'],
    ['general', 'How agents work'],
    ['safety', 'Safety'],
    ...(DESKTOP ? ([['workspace', 'Claudestrator directory'], ['workdirs', 'Work directories']] as const) : ([['workspace', 'Workspace']] as const)),
    ['claude', 'Claude Code'],
    ['notifications', 'Notifications'],
    ['config', 'Config files'],
  ];

  /** A setting: what it is, a word on what it does, and its control at the right. One with a single control is its label. */
  const setRow = ({ title, sub = '', control, group = false }: SetRowArgs) => {
    const el = group ? 'div' : 'label';
    return `<${el} class="st-row"><span class="st-text"><b>${title}</b>${sub ? `<span>${sub}</span>` : ''}</span><span class="st-control">${control}</span></${el}>`;
  };
  const toggle = (attrs: string, on: boolean) => `<span class="switch"><input type="checkbox" ${attrs} ${on ? 'checked' : ''}><span class="track"></span></span>`;
  const choice = (attrs: string, options: readonly (readonly [string, string])[], now: string) => `<select class="input" ${attrs}>${options.map(([v, label]) => `<option value="${esc(v)}" ${v === now ? 'selected' : ''}>${esc(label)}</option>`).join('')}</select>`;
  /** The usual numbers of a limit, with the one set now, and any other to type. `none` is what no limit is written as. */
  function limitChoice({ path, now, usual, text = String, none }: LimitChoiceArgs) {
    const numbers = [...new Set([...usual, ...(now === undefined ? [] : [now])])].sort((a, b) => a - b);
    const options: [string, string][] = [...(none === undefined ? [] : [[none, 'No limit'] as [string, string]]), ...numbers.map((n) => [String(n), text(n)] as [string, string]), ['__other', 'Other…']];
    return choice(`data-change="set-limit" data-path="${path}"`, options, now === undefined ? (none ?? '') : String(now));
  }

  /** Dark or light, as pictures of the page. With the editor's own colours only the editor decides. */
  function themePicker(s: SettingsData) {
    const themes: [PageLook['theme'], string][] = DESKTOP ? [['auto', 'Same as the system'], ['dark', 'Dark'], ['light', 'Light']] : [['auto', 'Same as the editor'], ['system', 'Same as the system'], ['dark', 'Dark'], ['light', 'Light']];
    const now = s.colors === 'editor' ? 'auto' : s.theme;
    return `<div class="st-themes" role="radiogroup" aria-label="Dark or light">${themes.map(([v, label]) => `<button class="st-theme" role="radio" aria-checked="${v === now}" data-action="pick-theme" data-value="${v}" ${s.colors === 'editor' && v !== 'auto' ? 'disabled' : ''}><span class="st-thumb ${v === 'auto' ? (DESKTOP ? 'system' : 'host') : v}" aria-hidden="true"><i></i></span><span>${label}</span></button>`).join('')}</div>
      <p class="muted small">${s.colors === 'editor' ? "With the editor's own colours it is as dark as the editor's theme." : `High contrast always comes from your ${DESKTOP ? 'system' : 'editor'}.`}</p>`;
  }

  /** "a, b and c". */
  const listed = (parts: string[]) => (parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}` : parts.join(''));

  /** Where the project's tasks are, and Move for what the workspace's `.orch` still holds. */
  function stateField(s: SettingsData) {
    if (!s.state) return '';
    const { root, inOrch, legacy } = s.state;
    const parts = legacy
      ? [
          ...(legacy.tasks ? [plural(legacy.tasks, 'task')] : []),
          ...(legacy.snapshots ? [`${plural(legacy.snapshots, 'earlier version')} of the config`] : []),
          ...(legacy.worktrees ? [`${plural(legacy.worktrees, 'worktree')}, which tests, linters and the editor see as code there`] : []),
        ]
      : [];
    const head = inOrch ? "This project's tasks are still in <code>.orch/</code> of the workspace." : "<code>.orch/</code> of the workspace still holds this project's state.";
    const move = parts.length
      ? `<div class="banner warn">${icon('alert')}<div class="grow"><b>${head}</b> ${esc(listed(parts))}. Move takes them to the work directory, out of your repos.</div><div class="banner-actions"><button class="btn sm" data-action="move-state">Move</button></div></div>`
      : '';
    return `${setRow({ title: 'Tasks, worktrees and logs', sub: `${inOrch ? 'In the workspace' : 'In the work directory, outside your repositories'}: <code>${esc(tilde(root))}</code>`, control: '<button class="btn sm" data-action="reveal-state">Open</button>', group: true })}${move}`;
  }

  /** Where Claudestrator works from: in an editor, the folder with the repos; on the desktop, its own directory and the repos it works on. */
  function workspaceSections(s: SettingsData, cfg: ConfigOk['config'] | null) {
    const from = s.workspaceFolderFrom === 'workspace' ? "set in this workspace's .vscode/settings.json" : s.workspaceFolder ? 'chosen here' : DESKTOP ? 'the default' : 'the first folder open in VS Code';
    const pick = `${s.workspaceFolder ? `<button class="btn ghost sm" data-action="reset-workspace">${DESKTOP ? 'Use the default' : 'Use the open folder'}</button>` : ''}<button class="btn sm" data-action="pick-workspace">${icon('folder')}Browse</button>`;
    const folder = `<code>${esc(tilde(s.root || ''))}</code>, ${from}`;
    if (!DESKTOP) {
      return `<section class="st-section" id="sec-workspace"><h2>Workspace</h2>
          ${setRow({ title: 'Folder', sub: `${folder}. Repositories can also live elsewhere: add them under Repos &amp; checks.`, control: pick, group: true })}
          ${stateField(s)}
        </section>`;
    }
    const root = s.root || '';
    // A repo's path is relative to the directory unless it is absolute (one added from elsewhere on disk).
    const where = (p: string) => (/^([\\/]|[A-Za-z]:)/.test(p) || !root ? p : `${root}/${p}`);
    const repos = cfg ? Object.values(cfg.repos) : [];
    return `<section class="st-section" id="sec-workspace"><h2>Claudestrator directory</h2>
          ${setRow({ title: 'Folder', sub: `${folder}. It holds the config (<code>.claudestrator/config.yaml</code>), the tasks, plans and reports.`, control: pick, group: true })}
          ${stateField(s)}
        </section>
        <section class="st-section" id="sec-workdirs"><h2>Work directories</h2>
          <p class="muted small">The repositories Claudestrator sees and works in, anywhere on disk. Agents read them; a task changes only the ones its plan names.</p>
          ${repos.map((r) => setRow({ title: esc(r.name), sub: `<code>${esc(tilde(where(r.path)))}</code>`, control: '', group: true })).join('') || '<p class="muted small">None yet: add the repositories (or a folder that holds them) agents should work in.</p>'}
          <div class="row"><button class="btn sm" data-action="nav" data-name="repos">${icon('plus')}${repos.length ? 'Add or change' : 'Add work directories'}</button></div>
        </section>`;
  }

  const SKILL_SCOPES = [
    { scope: 'user', added: 'Added for you', add: 'Add for me', where: 'for me' },
    { scope: 'project', added: 'Added to this project', add: 'Add to this project', where: 'from this project' },
  ] as const;

  /** A skill for your own sessions: where it is added, its main button, and the rest of what can be done in a menu. */
  function skillHtml(k: SkillView) {
    const places = SKILL_SCOPES.flatMap((p) => {
      const at = k[p.scope];
      return at ? [{ ...p, ...at, data: `data-name="${esc(k.name)}" data-scope="${p.scope}"` }] : [];
    });
    const there = places.filter((p) => p.state !== 'absent');
    const old = there.filter((p) => p.state === 'differs');
    const badges = there.map((p) => (p.state === 'current' ? `<span class="badge tone-ok" title="${esc(tilde(p.dir))}">${icon('check')}${p.added}</span>` : `<span class="badge tone-warn" title="${esc(`${tilde(p.dir)}: not the version this Claudestrator brings, an older one or changed by hand`)}">${icon('circle-alert')}Another version ${p.where}</span>`));
    const main = old[0] ? `<button class="btn sm" data-action="skill-add" ${old[0].data} title="Replaces it with this version">Update</button>` : there[0] ? '' : `<button class="btn sm" data-action="skill-add" ${places[0]!.data}>Add</button>`;
    const menu = places.map((p) =>
      p.state === 'absent'
        ? `<button data-action="skill-add" ${p.data}>${icon('plus')}${p.add}</button>`
        : `${p.state === 'differs' ? `<button data-action="skill-add" ${p.data}>${icon('refresh')}Update ${p.where}</button>` : ''}<button data-action="skill-open" ${p.data}>${icon('edit')}Open what is ${p.scope === 'user' ? 'mine' : "this project's"}</button><button class="danger" data-action="skill-remove" ${p.data}>${icon('trash')}Remove ${p.where}</button>`
    );
    return `<div class="st-row st-skill" data-skill="${esc(k.name)}">${icon('sparkles')}<span class="st-text"><b>${esc(k.label)}</b><span title="${esc(k.about)}">${esc(k.about.split(/(?<=\.) (?=[A-Z])/)[0])}</span></span>
      <span class="st-control">${badges.join('')}${main}<span class="menu-wrap"><button class="icon-btn" data-action="eff-menu" aria-label="More for ${esc(k.label)}" title="More">${icon('dots')}</button><div class="menu">${menu.join('')}</div></span></span></div>`;
  }

  /** The section whose heading was scrolled to last is the one the list marks. */
  function markSection() {
    if (!window.CS.onScreen(views.settings)) return;
    const seen = $$('.st-section').filter((el) => el.getBoundingClientRect().top < 160).at(-1) ?? $('.st-section');
    for (const b of $$('.st-nav button')) b.setAttribute('aria-current', String(`sec-${b.dataset.sec}` === seen?.id));
  }
  document.addEventListener('scroll', markSection, { capture: true, passive: true });

  /** "Other…" of a choice: a field to type in takes its place. */
  function typeInstead(el: FieldEl, field: string) {
    el.insertAdjacentHTML('afterend', field);
    const input = el.nextElementSibling;
    el.remove();
    if (input instanceof HTMLElement) input.focus();
  }

  views.settings = {
    s: null,
    c: null,
    k: null,
    async enter(route) {
      $('#view')!.innerHTML = `<div class="page st-page" data-region="settings"></div>`;
      await this.load();
      if (route.section) {
        const el = $(`#sec-${route.section}`);
        if (el) el.scrollIntoView({ behavior: 'smooth' });
      }
    },
    async load() {
      const [s, c, k] = await Promise.all([call('settings'), call('config'), call('skills')]);
      this.s = s;
      this.c = c;
      this.k = k;
      this.render();
    },
    onConfig() {
      this.load();
      window.CS.loadOverview(); // the page's colours come with it
    },
    refresh() {
      return window.CS.loadOverview();
    },
    render() {
      const { s, c } = this;
      if (!s || !c) return;
      const cfg = c.ok ? c.config : null;
      const h = s.health;
      const claude = h.checking ? null : h.claude;
      const lang = cfg ? cfg.language : 'English';
      const langs = [...new Set([...c.languages, lang])];
      const tag = projectTag(c);
      const p = cfg?.policy;
      const lim = cfg?.limits;
      const own = cfg?.git.mode === 'worktree';
      const words = ({ change, path, value, placeholder }: Record<'change' | 'path' | 'value' | 'placeholder', string>) => `<input class="input mono" data-change="${change}" data-path="${path}" value="${esc(value)}" placeholder="${placeholder}">`;
      patch(
        'settings',
        `<div class="st-layout">
        <div class="st-side"><h1>Settings</h1><nav class="st-nav" aria-label="Settings sections">${SETTINGS_SECTIONS.map(([id, label], i) => `<button data-action="settings-jump" data-sec="${id}" aria-current="${!i}">${label}</button>`).join('')}</nav></div>
        <div class="st-sections">
        ${!c.ok ? errorsHtml(c.errors) : ''}
        ${warningsHtml(c.warnings)}
        <section class="st-section" id="sec-look"><h2>Look</h2>
          ${themePicker(s)}
          ${setRow({ title: 'Colours', sub: 'The page and its buttons', control: choice('data-change="pick-colors" data-key="colors"', [['plum', 'Plum'], ['midnight', 'Midnight'], ['graphite', 'Graphite'], ['slate', 'Slate'], ['warm', 'Warm'], ['custom', 'Your own colour'], ...(DESKTOP ? [] : [['editor', "The editor's own"] as const])], s.colors) })}
          ${s.colors === 'custom' ? setRow({ title: 'Your colour', sub: 'The page is drawn in shades of it, as dark or light as text needs to stay readable', control: colourRow({ key: 'themeColor', name: "the page's colour", value: s.themeColor, start: window.CS.LOOK.themeColor }), group: true }) : ''}
          ${setRow({ title: 'Buttons', sub: 'RGB (61, 126, 255) or hex (#3d7eff). Empty: as in the colours above. What deletes or warns keeps its own colour', control: `${colourRow({ key: 'buttonColor', name: "the buttons' colour", value: s.buttonColor, start: window.CS.PALETTE_BUTTONS[s.colors] ?? '#f2eff6' })}<span class="button-sample" aria-hidden="true"><span class="btn sm primary">Start</span><span class="btn sm primary you">Approve</span><span class="btn sm">Edit</span></span>`, group: true })}
        </section>

        <section class="st-section" id="sec-general"><h2>How agents work</h2>
          ${setRow({ title: `Language ${tag(['language'])}`, sub: 'Of plans, reviews, questions and pull requests', control: choice('data-change="set-language"', [...langs.map((l) => [l, l] as const), ['__other', 'Other…']], lang) })}
          ${setRow({ title: `Where a task works ${tag(['git', 'mode'])}`, sub: own ? 'Its own copy of the repositories, so your checkout stays as it is and tasks run side by side' : 'Your checkouts switch to its branch; they must be clean, and one task works at a time', control: `<span class="segmented"><button data-action="set-git" data-value="worktree" aria-pressed="${own}">Own worktree</button><button data-action="set-git" data-value="branch" aria-pressed="${Boolean(cfg) && !own}">My checkout</button></span>`, group: true })}
          ${setRow({ title: `Base branch ${tag(['baseBranch'])}`, sub: 'Tasks branch off it, and pull requests target it', control: words({ change: 'set-value', path: 'baseBranch', value: cfg ? cfg.baseBranch : 'main', placeholder: 'main' }) })}
          ${setRow({ title: `Review rounds ${tag(['limits', 'reviewRounds'])}`, sub: 'Fixes before you are asked', control: limitChoice({ path: 'limits.reviewRounds', now: lim ? lim.reviewRounds : 2, usual: [0, 1, 2, 3, 4, 5] }) })}
          ${setRow({ title: `Tries to fix a red check ${tag(['limits', 'gateAttempts'])}`, control: limitChoice({ path: 'limits.gateAttempts', now: lim ? lim.gateAttempts : 3, usual: [1, 2, 3, 4, 5] }) })}
          ${setRow({ title: `Budget for a task ${tag(['limits', 'budgetUsd'])}`, sub: 'The task pauses when it is spent', control: limitChoice({ path: 'limits.budgetUsd', now: lim?.budgetUsd || undefined, usual: [5, 10, 25, 50, 100], text: (n) => `$${n}`, none: '0' }) })}
          ${setRow({ title: `Tasks at once ${tag(['limits', 'parallelTasks'])}`, sub: 'More of them wait in line', control: limitChoice({ path: 'limits.parallelTasks', now: lim?.parallelTasks, usual: [1, 2, 3, 4, 6, 8], none: '' }) })}
        </section>

        <section class="st-section" id="sec-safety"><h2>Safety</h2>
          <div class="st-always">${icon('shield')}<div><b>Always so, whatever you set here</b><p>Agents never commit, push, switch branches or run destructive git and rm commands. They edit only the repository of their step, never read your keys, publish nothing, and change nothing through MCP servers unless an agent's tools name the tool. Claudestrator never merges, never force-pushes, and pushes only after you confirm.</p></div></div>
          ${setRow({ title: 'Ask me before every edit and command', sub: 'Otherwise the rules above decide', control: toggle('data-change="set-setting" data-key="askPermissions"', Boolean(s.askPermissions)) })}
          ${setRow({ title: 'Open pull requests as drafts', control: toggle('data-change="set-bool" data-path="policy.draftPrsOnly"', !p || p.draftPrsOnly) })}
          ${setRow({ title: 'Leave AI out of commits and pull requests', sub: 'No co-author lines, no “generated with”', control: toggle('data-change="set-bool" data-path="policy.forbidAiAttribution"', Boolean(p?.forbidAiAttribution)) })}
          <h2 class="st-more">Sandbox</h2>
          ${setRow({ title: 'Run commands in the sandbox', sub: "Agents' commands, checks and git hooks: they write only in the task's repositories, read no keys, and reach only the hosts below. On macOS, Linux and WSL2", control: toggle('data-change="set-bool" data-path="policy.sandbox"', !p || p.sandbox) })}
          ${setRow({ title: 'Hosts they may reach', sub: "Besides npm, PyPI, Go, crates, RubyGems, Maven, Packagist and GitHub's downloads", control: words({ change: 'set-list', path: 'policy.network', value: p ? p.network.join(', ') : '', placeholder: 'npm.acme.corp, *.internal.example' }) })}
          ${setRow({ title: 'Folders they may write', sub: 'Build caches, with commas between them', control: words({ change: 'set-paths', path: 'policy.writable', value: p ? p.writable.join(', ') : '', placeholder: '~/.cache/go-build, ~/.gradle/caches' }) })}
          ${setRow({ title: 'Variables checks and git hooks still get', sub: "Ones that look like credentials are taken from them: name a test database's URL here", control: words({ change: 'set-list', path: 'policy.checkEnv', value: p ? p.checkEnv.join(', ') : '', placeholder: 'TEST_DATABASE_URL' }) })}
          ${setRow({ title: 'Open local ports', sub: 'For tests that start a server. On macOS they then also reach every service listening on this computer', control: toggle('data-change="set-bool" data-path="policy.localPorts"', Boolean(p?.localPorts)) })}
          ${setRow({ title: 'Widen it for a task without asking', sub: 'Only when an agent is blocked, for that task, and shown to you before the push. A host it reaches can be sent your code', control: toggle('data-change="set-bool" data-path="policy.autoWiden"', Boolean(p?.autoWiden)) })}
          <h2 class="st-more">Changes to a repository's own Claude and VS Code settings</h2>
          ${setRow({ title: 'When a task wants to change them', sub: 'Agents never write these files themselves (<code>.claude/</code>, <code>.mcp.json</code>, <code>.vscode/</code>): their hooks and servers run outside the sandbox', control: choice('data-change="set-value" data-path="policy.protectedChanges"', [['', 'Show me, I decide'], ['rules', 'Apply rules for agents, ask about the rest'], ['off', 'Only show me: I make them myself']], p && p.protectedChanges !== 'ask' ? p.protectedChanges : '') })}
        </section>

        ${workspaceSections(s, cfg)}

        <section class="st-section" id="sec-claude"><h2>Claude Code</h2>
          ${setRow({ title: 'Command line', sub: !claude ? 'Checking…' : claude.ok ? `<span class="st-ok">Found</span>, version ${esc(claude.version)} in <code>${esc(tilde(claude.path ?? ''))}</code>${s.claudePath ? ', chosen here' : ''}` : `<span class="st-bad">Not ready</span>: ${esc(claude.error || 'not found')}`, control: `${s.claudePath ? '<button class="btn ghost sm" data-action="reset-claude">Use the one on PATH</button>' : ''}<button class="btn ghost sm" data-action="pick-claude">Choose another</button><button class="btn sm" data-action="recheck">Check again</button>`, group: true })}
          ${setRow({ title: 'Account agents work under', sub: `${esc(s.account.email || s.account.label)}: ${esc(s.account.sourceText)}`, control: choice('data-change="set-account"', [['', 'Automatic'], ...s.accounts.map((a) => [a.dir, a.email && a.email !== a.label ? `${a.email} (${a.label})` : a.label] as const)], s.account.source === 'setting' ? (s.accounts.find((a) => a.current)?.dir ?? '') : '') })}
          ${setRow({ title: 'Settings agents load', sub: 'Without yours, your own plugins and hooks stay out of tasks. The repository\'s bring its CLAUDE.md and rules', control: ([['user', 'Yours'], ['project', 'Repository'], ['local', 'Local']] as const).map(([src, label]) => `<label class="check-line inline"><input type="checkbox" data-change="set-sources" value="${src}" ${(s.settingSources || []).includes(src) ? 'checked' : ''}><span>${label}</span></label>`).join(''), group: true })}
          <h2 class="st-more" id="sec-skills">Skills for your own sessions</h2>
          <p class="muted small">Your own Claude Code sessions, in a terminal or the Claude Code extension, use one when its job comes up. The agents of tasks do not need them.</p>
          ${(this.k || []).map(skillHtml).join('')}
        </section>

        <section class="st-section" id="sec-notifications"><h2>Notifications</h2>
          ${setRow({ title: 'Tell me', control: choice('data-change="set-setting" data-key="notifications"', [['all', 'When a task needs me or ends'], ['needsYou', 'Only when a task needs me'], ['off', 'Never']], s.notifications ?? 'all') })}
          ${setRow({ title: 'Sound', sub: 'Plays while the dashboard is open, also behind other windows, once you have clicked in it', control: choice('data-change="set-setting" data-key="sound"', [['all', 'When a task needs me or ends'], ['needsYou', 'Only when a task needs me'], ['off', 'No sound']], s.sound) })}
          ${setRow({ title: 'On your phone', sub: 'Telegram writes about what you choose there', control: '<button class="btn sm" data-action="nav" data-name="phone">Phone &amp; machines</button>', group: true })}
        </section>

        <section class="st-section" id="sec-config"><h2>Config files</h2>
          <p class="muted small">Each one overrides the one before, field by field: built in, yours, this workspace's.</p>
          <div class="row"><button class="btn sm" data-action="open-user-config">${icon('edit')}Yours</button><button class="btn sm" data-action="open-config">${icon('edit')}This workspace's</button></div>
        </section>
        </div>
        </div>`
      );
      markSection();
    },
    actions: {
      'reset-color': async (el) => {
        if (await save({ method: 'updateSetting', params: { key: el.dataset.key, value: window.CS.LOOK[el.dataset.key as keyof PageLook] } })) views.settings.load();
      },
      'reveal-state': () => attempt('revealState'),
      'move-state': async () => {
        const r = await attempt('moveState');
        if (!r || !r.moved) return;
        const notes = [...(r.kept.length ? [`left in .orch: ${r.kept.join('; ')}`] : []), ...(r.unrepaired.length ? [`git could not be told of ${r.unrepaired.join('; ')}: run git worktree repair in it`] : [])];
        toast(notes.length ? `Moved; ${notes.join('. ')}` : "Moved: this project's tasks are in the work directory now", notes.length ? 'warn' : 'ok');
        await window.CS.loadOverview();
        views.settings.load();
      },
      'reset-workspace': async () => {
        await attempt('updateSetting', { key: 'workspaceFolder', value: '' });
        await window.CS.loadOverview();
        views.settings.load();
      },
      'pick-theme': async (el) => {
        if (!(await save({ method: 'updateSetting', params: { key: 'theme', value: el.dataset.value }, ok: null }))) return;
        await window.CS.loadOverview();
        views.settings.load();
      },
      'set-git': async (el) => {
        const branch = el.dataset.value === 'branch';
        if (await save({ method: 'setValue', params: { keyPath: ['git', 'mode'], value: branch ? undefined : 'worktree' }, ok: `New tasks use ${branch ? 'branches in your checkouts' : 'worktrees'}` })) views.settings.load();
      },
      'reset-claude': async () => {
        if (await save({ method: 'updateSetting', params: { key: 'claudePath', value: '' } })) views.settings.load();
      },
      'pick-claude': async () => {
        await attempt('pickClaude');
        views.settings.load();
      },
      'open-user-config': () => attempt('openConfig', { which: 'user' }),
      'skill-add': async (el) => {
        const scope = el.dataset.scope === 'project' ? 'project' : 'user';
        if (await attempt('addSkill', { name: el.dataset.name, scope }, `${el.dataset.name} added ${scope === 'user' ? 'for you' : 'to this project'}: Claude Code picks it up in its next session`)) views.settings.load();
      },
      'skill-open': (el) => attempt('openSkill', { name: el.dataset.name, scope: el.dataset.scope === 'project' ? 'project' : 'user' }),
      'skill-remove': async (el) => {
        const r = await attempt('removeSkill', { name: el.dataset.name, scope: el.dataset.scope === 'project' ? 'project' : 'user' });
        if (r && r.removed) views.settings.load();
      },
      'settings-jump': (el) => {
        $(`#sec-${el.dataset.sec}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      },
    },
    inputs: {
      // While the picker is open the page shows the colour; it is saved as the picker closes.
      'try-color': (el) => (el.dataset.key === 'buttonColor' ? window.CS.setButtons(el.value) : window.CS.setColors({ colors: 'custom', themeColor: el.value })),
    },
    changes: {
      'set-language': async (el) => {
        const value = el.value;
        if (value === '__other') {
          typeInstead(el, '<input class="input" data-change="set-value" data-path="language" placeholder="e.g. Czech">');
          return;
        }
        if (await save({ method: 'setValue', params: { keyPath: ['language'], value: value === 'English' ? undefined : value } })) views.settings.load();
      },
      'set-value': async (el) => {
        const keyPath = el.dataset.path.split('.');
        if (await save({ method: 'setValue', params: { keyPath, value: el.value.trim() || undefined } })) views.settings.load();
      },
      'set-limit': async (el) => {
        const keyPath = el.dataset.path.split('.');
        const raw = el.value.trim();
        if (raw === '__other') return typeInstead(el, `<input class="input" type="number" min="0" data-change="set-limit" data-path="${esc(el.dataset.path)}">`);
        const value = raw === '' ? undefined : Number(raw);
        if (value !== undefined && Number.isNaN(value)) return toast('Enter a number', 'warn');
        if (await save({ method: 'setValue', params: { keyPath, value } })) views.settings.load();
      },
      'set-bool': async (el) => {
        if (await save({ method: 'setValue', params: { keyPath: el.dataset.path.split('.'), value: el.checked } })) views.settings.load();
      },
      'set-list': async (el) => {
        const value = el.value.split(/[\s,]+/).filter(Boolean);
        if (await save({ method: 'setValue', params: { keyPath: el.dataset.path.split('.'), value: value.length ? value : undefined } })) views.settings.load();
      },
      'set-paths': async (el) => {
        // Paths may hold spaces, so only commas separate them.
        const value = el.value.split(',').map((p) => p.trim()).filter(Boolean);
        if (await save({ method: 'setValue', params: { keyPath: el.dataset.path.split('.'), value: value.length ? value : undefined } })) views.settings.load();
      },
      'set-setting': async (el) => {
        const value = el.type === 'checkbox' ? el.checked : el.value.trim();
        if (await save({ method: 'updateSetting', params: { key: el.dataset.key, value } })) views.settings.load();
      },
      // A palette comes with its own buttons: a colour picked for the last one's would hide them.
      'pick-colors': async (el) => {
        const own = el.value !== 'custom' && (S.overview?.buttonColor ?? '') !== '';
        if (!(await save({ method: 'updateSetting', params: { key: 'colors', value: el.value } }))) return;
        if (own) await save({ method: 'updateSetting', params: { key: 'buttonColor', value: '' } });
        views.settings.load();
      },
      'set-color': async (el) => {
        // Emptied, the buttons have the palette's colour again.
        const value = !el.value.trim() && el.dataset.key === 'buttonColor' ? '' : window.CS.hexOf(el.value);
        if (value === null) return toast('Not a colour: type RGB (61, 126, 255) or hex (#3d7eff)', 'warn');
        if (await save({ method: 'updateSetting', params: { key: el.dataset.key, value } })) views.settings.load();
      },
      'set-account': async (el) => {
        if (await save({ method: 'setAccount', params: { dir: el.value || null } })) views.settings.load();
      },
      'set-sources': async () => {
        const value = $$<HTMLInputElement>('[data-change="set-sources"]').filter((c) => c.checked).map((c) => c.value);
        if (await save({ method: 'updateSetting', params: { key: 'settingSources', value } })) views.settings.load();
      },
    },
  };

  // ---------- MCP servers ----------

  interface McpLabel {
    label: string;
    hint: string;
    /** Its colour (`tone-…`) and icon. */
    tone: string;
    glyph: string;
  }
  const MCP_INSTALLED: McpLabel = { label: 'Not checked yet', hint: 'Claude Code has it, and the check has not reached it', tone: 'warn', glyph: 'circle-alert' };
  const MCP_STATE: Record<string, McpLabel> = {
    connected: { label: 'Connected', hint: 'It answers', tone: 'ok', glyph: 'circle-check' },
    installed: MCP_INSTALLED,
    needs_auth: { label: 'Needs you to sign in', hint: 'The sign-in expired or never happened', tone: 'error', glyph: 'circle-x' },
    failed: { label: 'Does not answer', hint: 'Claude Code cannot connect to it', tone: 'error', glyph: 'circle-x' },
  };
  /** How a server is, in words: what keeps it from being checked comes before "not checked". */
  function mcpState(x: McpServerView): McpLabel {
    const st = MCP_STATE[x.state] ?? MCP_INSTALLED;
    if (x.missing) return { ...st, label: 'Not loaded for this account', tone: 'warn', glyph: 'circle-alert' };
    if (x.disabled) return { ...st, label: 'Off for this project' };
    if (x.pending) return { ...st, label: 'Waits for your yes in Claude Code' };
    return st;
  }

  /** What keeps servers from working, in one line over the page, with the sign-in to all that need one. */
  function mcpWarning(servers: readonly McpServerView[]) {
    const needs = servers.filter((x) => x.state === 'needs_auth');
    const silent = servers.filter((x) => x.state === 'failed');
    const bad = needs.length + silent.length;
    if (!bad) return '';
    const names = (list: readonly McpServerView[]) => esc(listed(list.map((x) => x.name)));
    const text = [
      needs.length ? `${names(needs)} ${needs.length === 1 ? 'needs' : 'need'} you to sign in.` : '',
      silent.length ? `${names(silent)} ${silent.length === 1 ? 'does' : 'do'} not answer.` : '',
      `Until then agents work without ${bad === 1 ? 'it' : 'them'}.`,
    ].filter(Boolean);
    const ask = needs.filter((x) => x.canLogin && !x.login);
    const button = ask.length ? `<button class="btn primary sm" data-action="mcp-login-all">${ask.length === 1 ? 'Sign in' : ask.length === 2 ? 'Sign in to both' : `Sign in to all ${ask.length}`}</button>` : '';
    return `<div class="in-warning">${icon('circle-alert')}<span class="grow">${text.join(' ')}</span>${button}</div>`;
  }

  const MCP_ORDER: Record<string, number> = { failed: 0, needs_auth: 0, installed: 1, connected: 2 };
  const order = (x: McpServerView) => MCP_ORDER[x.state] ?? 3;

  views.mcp = {
    m: null,
    s: null,
    c: null,
    details: {},
    async enter(route) {
      $('#view')!.innerHTML = `<div class="page mcp-page" data-region="mcp"></div>`;
      this.details = {};
      // Sent to a card (from a scenario's Ticket node, say): it opens, to show what you came for.
      if (route.section) {
        S.ui.integrationsOpen = { ...S.ui.integrationsOpen, [route.section]: true };
        persist();
      }
      await this.load();
      if (route.section) $(`#sec-${route.section}`)?.scrollIntoView({ block: 'start' });
    },
    async load(refresh) {
      const [m, s, c] = await Promise.all([call('mcp', { refresh: Boolean(refresh) }), call('settings'), call('config')]);
      this.m = m;
      this.s = s;
      this.c = c;
      this.render();
    },
    refresh() {
      return Promise.all([window.CS.loadOverview(), this.load()]);
    },
    leave() {
      dropTyped('mcp:');
    },
    render() {
      const m = this.m;
      if (!m) return;
      const sorted = [...m.servers].sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name));
      // The servers you hid are listed apart, folded, and counted nowhere.
      const servers = sorted.filter((x) => !m.hidden.includes(x.name));
      const hidden = sorted.filter((x) => m.hidden.includes(x.name));
      const hiddenOpen = Boolean(S.ui.mcpHiddenOpen);
      patch(
        'mcp',
        `<div class="page-head"><h1>Integrations</h1>
          <div class="row"><span class="muted small">${m.checking ? '<span class="spinner xs"></span> Checking…' : m.checkedAt ? `Checked ${ago(m.checkedAt)}` : ''}</span><button class="btn" data-action="mcp-refresh" title="Runs claude mcp list, which contacts every server" ${m.checking ? 'disabled' : ''}>${icon('refresh')}Check again</button></div></div>
        ${mcpWarning(servers)}
        ${this.s && this.c ? `<h2>Where work comes from</h2><div class="in-cards">${atlassianCard(this.s, this.c)}${githubCard(this.s.health)}${bitbucketCard(this.s)}</div>` : ''}
        <div class="in-title"><h2>MCP servers</h2>${m.account ? `<span class="muted small" title="${esc(`${tilde(m.account.shownDir)} · ${m.account.sourceText}`)}">What Claude Code loads for ${esc(m.account.email || m.account.label)} <button class="link small" data-action="open-account-menu">Switch account</button></span>` : ''}</div>
        ${m.error ? `<div class="banner error">${icon('alert')}<div class="grow"><b>The check failed.</b><pre class="log small">${esc(m.error)}</pre></div></div>` : ''}
        ${servers.length ? `<div class="mcp-list">${servers.map((x) => this.row(x, { checking: m.checking, hidden: false })).join('')}</div>` : hidden.length ? `<p class="muted small">Every server is hidden.</p>` : `<div class="empty-state">${icon('plug', 'big')}<h2>No MCP servers configured</h2><p>Add one in a terminal, e.g. <code>claude mcp add --transport http sentry https://mcp.sentry.dev/mcp</code>, then check again.</p></div>`}
        ${hidden.length ? `<button class="mcp-hidden-fold" data-action="mcp-hidden-fold" aria-expanded="${hiddenOpen}">${icon('chevron', 'chev')}<span>Hidden · ${hidden.length}</span><span class="muted small">their errors count in no warning; Show brings one back</span></button>
          ${hiddenOpen ? `<div class="mcp-list mcp-hidden">${hidden.map((x) => this.row(x, { checking: m.checking, hidden: true })).join('')}</div>` : ''}` : ''}`
      );
    },
    agentsMenu(server) {
      const c = this.c;
      if (!c || !c.ok || !c.agents.length) return '';
      const using = c.agents.filter((a) => seesServer(a, server));
      const label = using.length === c.agents.length ? 'All agents' : using.length ? plural(using.length, 'agent') : 'No agent';
      const item = (a: AgentView) => {
        const on = seesServer(a, server);
        const reach = a.mcp === false ? 'no MCP servers' : a.mcpServers ? `${plural(a.mcpServers.length, 'server')} of its own` : 'every server';
        return `<button role="menuitemcheckbox" aria-checked="${on}" data-action="mcp-agent" data-server="${esc(server)}" data-agent="${esc(a.name)}">${on ? icon('check') : '<span class="ic"></span>'}<span class="${agentColor(a.color)}"><span class="adot"></span></span><span class="grow">${esc(a.name)}${a.enabled ? '' : ' <span class="muted small">off</span>'}</span><span class="muted small">${reach}</span></button>`;
      };
      return `<span class="menu-wrap mcp-agents" data-server="${esc(server)}">
        <button class="btn ghost sm" data-action="eff-menu" aria-haspopup="menu" title="${esc(using.length ? `Used by ${using.map((a) => a.name).join(', ')}` : 'No agent uses it')}">${icon('users')}${label}${icon('chevron', 'sc-caret')}</button>
        <div class="menu mcp-agents-menu" role="menu">
          <div class="menu-title">Agents that use ${esc(server)}</div>
          ${c.agents.map(item).join('')}
          <div class="menu-note muted small">${icon('info')}An agent without the tick does not see its tools.</div>
        </div>
      </span>`;
    },
    row(x, { checking, hidden }) {
      const st = mcpState(x);
      const plugin = x.name.startsWith('plugin:') ? x.name.split(':')[1] : null;
      const bad = !hidden && (x.state === 'failed' || x.state === 'needs_auth');
      const why = x.detail && !x.disabled && !x.pending ? x.detail : st.hint;
      const { login } = x;
      const opened = this.details[x.name];
      const name = esc(x.name);
      const sign = !x.canLogin ? '' : login ? `<button class="btn sm" data-action="mcp-show-login" data-name="${name}">Show terminal</button><button class="btn ghost sm" data-action="mcp-cancel" data-name="${name}">Cancel</button>` : `<button class="btn ${bad ? 'primary' : ''} sm" data-action="mcp-login" data-name="${name}">${x.state === 'connected' ? 'Sign in again' : 'Sign in'}</button>`;
      return `<div class="mcp-row tone-${st.tone}">
        <div class="mcp-main">
          ${checking && x.state === 'installed' ? '<span class="spinner xs"></span>' : icon(st.glyph)}
          <b class="mcp-name" title="${name}">${name}</b>
          <span class="mcp-state" title="${esc(why)}">${esc(st.label)}</span>
          <span class="mcp-target" title="${esc(x.target ?? '')}">${esc(x.target ?? '')}</span>
          <span class="mcp-actions">${bad || login ? sign : ''}<button class="btn ghost sm" data-action="mcp-details" data-name="${name}" aria-expanded="${Boolean(opened)}">${opened ? 'Close' : 'Details'}</button></span>
        </div>
        ${login ? `<div class="mcp-login"><span class="spinner xs"></span> A terminal is running <code>claude mcp login ${name}</code>. Finish the sign-in in the browser it opens; if the terminal asks for the redirect URL, paste it there. The list checks again when it is done.</div>` : ''}
        ${opened ? `<div class="mcp-more">
          <div class="row"><span class="chip small">${esc(x.scope)}</span>${x.transport ? `<span class="chip small mono">${esc(x.transport)}</span>` : ''}${plugin ? `<span class="muted small">Comes with the Claude Code plugin “${esc(plugin)}”</span>` : ''}${bad ? `<span class="small">${esc(why)}</span>` : ''}</div>
          <pre class="log small">${esc(opened === true ? 'Loading…' : opened)}</pre>
          <div class="row">${this.agentsMenu(x.name)}${bad || login ? '' : sign}<button class="btn ghost sm" data-action="mcp-hide" data-name="${name}" data-hidden="${hidden ? '0' : '1'}" title="${hidden ? 'Show it, and count its errors again' : 'Hide it: its errors count in no warning. The agents still have it.'}">${icon(hidden ? 'eye' : 'eyeOff')}${hidden ? 'Show' : 'Hide'}</button></div>
        </div>` : ''}
      </div>`;
    },
    changes: {
      'set-list': async (el) => {
        const value = el.value.split(/[\s,]+/).filter(Boolean);
        if (await save({ method: 'setValue', params: { keyPath: el.dataset.path.split('.'), value: value.length ? value : undefined } })) views.mcp.load();
      },
      // The default (in data-key) is written as no setting at all.
      'set-intake': async (el) => {
        if (await save({ method: 'setValue', params: { keyPath: el.dataset.path.split('.'), value: el.value === el.dataset.key ? undefined : el.value }, ok: 'Tickets read over MCP use it from the next task' })) views.mcp.load();
      },
    },
    actions: {
      'at-save': async () => {
        const token = $<HTMLInputElement>('#at-token')!.value.trim();
        if (await save({ method: 'saveAtlassian', params: { site: $<HTMLInputElement>('#at-site')!.value, email: $<HTMLInputElement>('#at-email')!.value, ...(token && { token }) } })) await savedCard('atlassian');
      },
      'at-forget': async () => {
        if (await save({ method: 'saveAtlassian', params: { site: $<HTMLInputElement>('#at-site')!.value, email: $<HTMLInputElement>('#at-email')!.value, token: '' }, ok: 'Token removed' })) await savedCard('atlassian');
      },
      'bb-save': async () => {
        const token = $<HTMLInputElement>('#bb-token')!.value.trim();
        if (await save({ method: 'saveBitbucket', params: { email: $<HTMLInputElement>('#bb-email')!.value, ...(token && { token }) } })) await savedCard('bitbucket');
      },
      'bb-forget': async () => {
        if (await save({ method: 'saveBitbucket', params: { email: $<HTMLInputElement>('#bb-email')!.value, token: '' }, ok: 'Token removed' })) await savedCard('bitbucket');
      },
      'bb-test': async () => {
        const me = await attempt('testBitbucket');
        if (me) toast(`Bitbucket: connected as ${me.name}${me.email ? ` (${me.email})` : ''}`, 'ok');
      },
      'at-test': async () => {
        const me = await attempt('testAtlassian');
        if (me) toast(`Connected as ${me.name}${me.email ? ` (${me.email})` : ''}`, 'ok');
      },
      'mcp-refresh': async () => {
        await views.mcp.load(true);
      },
      'mcp-login': async (el) => {
        el.disabled = true;
        if ((await attempt('mcpLogin', { name: el.dataset.name })) !== undefined) views.mcp.load();
        else el.disabled = false;
      },
      'mcp-login-all': async (el) => {
        el.disabled = true;
        const m = views.mcp.m;
        for (const x of m ? m.servers.filter((s) => s.state === 'needs_auth' && s.canLogin && !s.login && !m.hidden.includes(s.name)) : []) await attempt('mcpLogin', { name: x.name });
        await views.mcp.load();
      },
      'gh-account': () => attempt('ghAccount'),
      'mcp-hide': async (el) => {
        if ((await attempt('setMcpHidden', { name: el.dataset.name, hidden: el.dataset.hidden === '1' })) === undefined) return;
        // The rail's warning and the nav badge count the shown servers only.
        await views.mcp.refresh!();
      },
      'integ-fold': (el) => {
        const key = el.dataset.key ?? '';
        dropTyped(`mcp:${key}:`);
        S.ui.integrationsOpen = { ...S.ui.integrationsOpen, [key]: !integrationOpen(key) };
        persist();
        views.mcp.render();
      },
      'mcp-agent': async (el) => {
        const c = views.mcp.c;
        const a = c && c.ok ? c.agents.find((x) => x.name === el.dataset.agent) : undefined;
        const server = el.dataset.server ?? '';
        if (!a || !server) return;
        const on = !seesServer(a, server);
        const change = serverPatch({ a, server, on, all: (views.mcp.m ? views.mcp.m.servers : []).map((x) => x.name) });
        if (!(await save({ method: 'updateAgent', params: { name: a.name, patch: change }, ok: `${a.name} ${on ? 'uses' : 'no longer uses'} ${server}` }))) return;
        await views.mcp.load();
        // The menu stays open, for the next agent.
        $$('.mcp-agents').find((w) => w.dataset.server === server)?.classList.add('open');
      },
      'mcp-hidden-fold': () => {
        S.ui.mcpHiddenOpen = !S.ui.mcpHiddenOpen;
        persist();
        views.mcp.render();
      },
      'mcp-show-login': (el) => attempt('mcpShowLogin', { name: el.dataset.name }),
      'mcp-cancel': async (el) => {
        await attempt('mcpCancelLogin', { name: el.dataset.name });
        views.mcp.load();
      },
      'mcp-details': async (el) => {
        const v = views.mcp;
        const name = el.dataset.name;
        if (v.details[name]) {
          delete v.details[name];
          return v.render();
        }
        v.details[name] = true;
        v.render();
        const text = await attempt('mcpDetails', { name });
        v.details[name] = text || '(no details)';
        v.render();
      },
    },
  };

  // ---------- sync repos ----------

  /** What a repo's pull came to, in a line. */
  function pullLine(p: RepoSync['pull']): { tone: string; icon: string; text: string } {
    switch (p.kind) {
      case 'updated':
        return { tone: 'ok', icon: 'check', text: `${p.branch} updated ${p.from}..${p.to}` };
      case 'up-to-date':
        return { tone: 'ok', icon: 'check', text: `${p.branch} is up to date` };
      case 'merged':
        return { tone: 'ok', icon: 'check', text: `the default branch merged into ${p.branch} (${p.from}..${p.to})` };
      case 'conflict':
        return { tone: 'error', icon: 'alert', text: `merging origin/${p.base} into ${p.branch} stopped on conflicts in ${plural(p.files.length, 'file')}: ${p.files.slice(0, 4).join(', ')}${p.files.length > 4 ? ', …' : ''}` };
      case 'skipped':
        return { tone: 'warn', icon: 'info', text: `${p.branch ? `${p.branch}: ` : ''}not pulled: ${p.reason}` };
      case 'failed':
        return { tone: 'error', icon: 'alert', text: `${p.branch ? `${p.branch}: ` : ''}${p.reason}` };
    }
  }

  views.sync = {
    r: null,
    run: null,
    deleted: {},
    running: false,
    confirming: false,
    async enter() {
      $('#view')!.innerHTML = `<div class="page sync-page" data-region="sync"></div>`;
      this.run = null;
      this.deleted = {};
      this.confirming = false;
      await this.load();
    },
    async load() {
      this.r = await call('repos');
      this.render();
    },
    onConfig() {
      if (!this.running) this.load();
    },
    /** The repos ticked: the ones picked last time that the config still has, or every one. */
    picked() {
      const names = (this.r && this.r.ok ? this.r.repos : []).map((x) => x.name);
      const kept = (Array.isArray(S.ui.syncRepos) ? S.ui.syncRepos : names).filter((n): n is string => typeof n === 'string' && names.includes(n));
      return kept;
    },
    pick(names) {
      S.ui.syncRepos = names;
      persist();
      this.render();
    },
    render() {
      const r = this.r;
      if (!r) return;
      if (!r.ok) return void patch('sync', `<h1>${icon('refresh')}Sync repos</h1><div class="banner error">${icon('alert')}<div class="grow">${r.errors.map(esc).join('<br>')}</div></div>`);
      const picked = this.picked();
      const sets = Object.entries(r.repoSets);
      const same = (list: string[]) => list.length === picked.length && list.every((n) => picked.includes(n));
      const repoBox = (x: RepoView) => `<label class="sync-repo"><input type="checkbox" data-change="sync-pick" data-name="${esc(x.name)}" ${picked.includes(x.name) ? 'checked' : ''}><b>${esc(x.name)}</b>${x.status && x.status.branch ? `<span class="chip small">${icon('branch')}${esc(x.status.branch)}</span>` : ''}${x.status && x.status.dirty ? `<span class="badge tone-warn">${plural(x.status.dirty, 'change')}</span>` : ''}</label>`;
      const setChip = ([name, list]: [string, string[]]) => `<span class="sync-set ${same(list) ? 'on' : ''}"><button class="chip" data-action="sync-set" data-name="${esc(name)}" title="${esc(list.join(', '))}">${esc(name)} <span class="muted">${list.length}</span></button><button class="icon-btn xs" data-action="sync-set-delete" data-name="${esc(name)}" aria-label="${esc(`Forget the set ${name}`)}" title="Forget this set">${icon('x')}</button></span>`;
      patch(
        'sync',
        `<div class="page-head"><div><h1>${icon('refresh')}Sync repos</h1>
          <p class="lead">Pulls origin's default branch into each repo: on the default branch a fast-forward, on a feature branch a merge, and a merge that stops on conflicts goes to Claude Code. Then it lists the branches the default branch already holds, here and on origin, for you to delete.</p></div>
          <div class="row"><button class="btn" data-action="nav" data-name="repos">${icon('repo')}Repos & checks</button></div></div>
        <section class="card sync-pick">
          ${sets.length ? `<div class="sync-sets"><span class="muted small">Sets</span>${sets.map(setChip).join('')}</div>` : ''}
          <div class="sync-repos">${r.repos.map(repoBox).join('') || '<span class="muted">No repos configured yet: add them in Repos & checks.</span>'}</div>
          <div class="row sync-actions">
            <button class="btn ghost sm" data-action="sync-all">All</button><button class="btn ghost sm" data-action="sync-none">None</button>
            <span class="grow"></span>
            <input class="input sm sync-set-name" id="sync-set-name" placeholder="Name this set, e.g. Backend" maxlength="40">
            <button class="btn sm" data-action="sync-set-save" ${picked.length ? '' : 'disabled'}>${icon('check')}Save set</button>
            <button class="btn primary" data-action="sync-run" ${picked.length && !this.running ? '' : 'disabled'}>${this.running ? '<span class="spinner xs"></span> Syncing…' : `${icon('refresh')}Pull & find merged branches`}</button>
          </div>
        </section>
        ${this.run ? this.results(this.run) : ''}`
      );
    },
    results(run) {
      const offered = run.repos.flatMap((x) => x.merged);
      const skipped = S.ui.syncSkip || [];
      const branchRow = (b: MergedBranch) => {
        const done = this.deleted[b.id];
        const what = b.scope === 'origin' ? `<span class="chip small">origin</span>` : `<span class="chip small">local</span>`;
        const note = b.switchTo ? `checked out: switches to ${b.switchTo} first` : b.worktree ? `removes its worktree ${b.worktree}` : b.tip ? `at ${b.tip}` : '';
        if (done) return `<div class="sync-branch ${done.ok ? 'gone' : 'failed'}">${icon(done.ok ? 'check' : 'alert')}${what}<code>${esc(b.branch)}</code><span class="muted small">${esc(done.ok ? done.note || 'deleted' : done.note || 'not deleted')}</span></div>`;
        return `<label class="sync-branch"><input type="checkbox" class="sync-del" data-change="sync-skip" data-id="${esc(b.id)}" ${skipped.includes(b.id) ? '' : 'checked'}>${what}<code>${esc(b.branch)}</code><span class="muted small">${esc(note)}</span></label>`;
      };
      const repoCard = (x: RepoSync) => {
        const p = pullLine(x.pull);
        return `<section class="card sync-result">
          <div class="row"><b class="sync-repo-name">${icon('repo')}${esc(x.repo)}</b><span class="tone-${p.tone} sync-pull">${icon(p.icon)}${esc(p.text)}</span><span class="grow"></span>${x.pull.kind === 'conflict' ? `<button class="btn sm primary" data-action="sync-resolve" data-repo="${esc(x.repo)}" title="Claude Code in a terminal, in this repo, to resolve the conflicts and conclude the merge. Nothing is pushed.">${icon('sparkles')}Resolve with Claude</button>` : ''}</div>
          ${x.warning ? `<div class="muted small sync-warn">${icon('info')}<span>${esc(x.warning)}</span></div>` : ''}
          ${x.merged.length ? `<div class="sync-branches">${x.merged.map(branchRow).join('')}</div>` : x.pull.kind === 'conflict' ? '<div class="muted small">Its merged branches are looked for once the merge is concluded: sync again then.</div>' : x.base ? '<div class="muted small">No merged branches.</div>' : ''}
          ${x.kept.length ? `<details class="sync-kept"><summary class="muted small">${plural(x.kept.length, 'merged branch', 'merged branches')} kept</summary>${x.kept.map((k) => `<div class="small"><code>${esc(k.branch)}</code> <span class="muted">${esc(k.reason)}</span></div>`).join('')}</details>` : ''}
        </section>`;
      };
      const pending = offered.filter((b) => !this.deleted[b.id]);
      const onOrigin = pending.filter((b) => b.scope === 'origin').length;
      const foot = pending.length
        ? `<div class="row sync-foot">${this.confirming ? `<span class="tone-error small">${icon('alert')}Deletes the ticked branches${onOrigin ? `, ${onOrigin} of them on origin, for everyone` : ''}. A local one comes back with <code>git branch &lt;name&gt; &lt;tip&gt;</code>.</span><span class="grow"></span><button class="btn ghost" data-action="sync-cancel">Cancel</button><button class="btn danger" data-action="sync-delete">${icon('x')}Delete them</button>` : `<span class="muted small">Untick what should stay.</span><span class="grow"></span><button class="btn warn" data-action="sync-confirm">${icon('x')}Delete the ticked branches…</button>`}</div>`
        : '';
      return `<h3 class="section-title">Results</h3>${run.repos.map(repoCard).join('')}${foot}`;
    },
    actions: {
      'sync-all': () => views.sync.pick((views.sync.r && views.sync.r.ok ? views.sync.r.repos : []).map((x) => x.name)),
      'sync-none': () => views.sync.pick([]),
      'sync-set': (el) => {
        const list = views.sync.r ? views.sync.r.repoSets[el.dataset.name ?? ''] : undefined;
        if (list) views.sync.pick([...list]);
      },
      'sync-set-save': async () => {
        const name = ($<HTMLInputElement>('#sync-set-name')?.value || '').trim();
        if (!/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/.test(name)) return toast('Name the set: letters, digits, spaces, ".", "_" or "-", up to 40', 'warn');
        if (await attempt('setValue', { keyPath: ['repoSets', name], value: views.sync.picked() }, `Saved the set ${name}`)) await views.sync.load();
      },
      'sync-set-delete': async (el) => {
        const name = el.dataset.name ?? '';
        if (await attempt('setValue', { keyPath: ['repoSets', name], value: undefined }, `Forgot the set ${name}`)) await views.sync.load();
      },
      'sync-run': async () => {
        const v = views.sync;
        const repos = v.picked();
        if (!repos.length || v.running) return;
        v.running = true;
        v.confirming = false;
        v.render();
        const run = await attempt('syncRepos', { repos });
        v.running = false;
        if (run) {
          v.run = run;
          v.deleted = {};
          S.ui.syncSkip = [];
          persist();
        }
        await v.load();
      },
      'sync-confirm': () => {
        views.sync.confirming = true;
        views.sync.render();
      },
      'sync-cancel': () => {
        views.sync.confirming = false;
        views.sync.render();
      },
      'sync-delete': async (el) => {
        const v = views.sync;
        if (!v.run) return;
        const ids = $$<HTMLInputElement>('.sync-del').filter((c) => c.checked).map((c) => c.dataset.id ?? '').filter(Boolean);
        if (!ids.length) return toast('Nothing is ticked', 'warn');
        el.setAttribute('disabled', '');
        const done = await attempt('syncDelete', { runId: v.run.runId, ids });
        v.confirming = false;
        if (done) {
          for (const d of done) v.deleted[d.id] = d;
          const failed = done.filter((d) => !d.ok).length;
          toast(failed ? `${plural(done.length - failed, 'branch', 'branches')} deleted, ${failed} not: see why under each` : `${plural(done.length, 'branch', 'branches')} deleted`, failed ? 'warn' : 'ok');
        }
        await v.load();
      },
      'sync-resolve': async (el) => {
        const v = views.sync;
        if (v.run && (await attempt('syncResolve', { runId: v.run.runId, repo: el.dataset.repo ?? '' })) !== undefined) toast('Claude Code opened in a terminal in that repo. Sync again once the merge is concluded.', 'ok');
      },
    },
    changes: {
      // An untick stays through the page being drawn again.
      'sync-skip': (el) => {
        const id = el.dataset.id ?? '';
        const now = (S.ui.syncSkip || []).filter((x) => x !== id);
        S.ui.syncSkip = el.checked ? now : [...now, id];
        persist();
      },
      'sync-pick': (el) => {
        const v = views.sync;
        const name = el.dataset.name ?? '';
        const now = v.picked().filter((n) => n !== name);
        v.pick(el.checked ? [...now, name] : now);
      },
    },
  };

  window.CS.boot();
})();
