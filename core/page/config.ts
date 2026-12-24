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

interface ServerPatchArgs {
  a: AgentView;
  server: string;
  on: boolean;
  all: string[];
}

interface IntegrationHeadArgs {
  key: string;
  glyph: string;
  name: string;
}

(function () {
  const { call, attempt, save, errorsHtml, toast, icon, esc, $, $$, plural, warnTip, OUTPUT_INFO, SCENARIO_INFO, agentColor, agentAv, phoneMay, okConfig, go, views, patch, dur, fmtTokens, ago, EFFORT_LABEL, EFFORT_HINT, ALL_EFFORTS, modelChoices, libraryMove, S, persist, servicesWaitHtml } = window.CS;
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

  /** A path as you would write it: your home folder as `~`. */
  const tilde = (dir: string) => dir.replace(/^(\/Users|\/home)\/[^/]+/, '~');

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
          : `<span class="chip small" title="${esc(st.last ? `Last commit: ${st.last}` : 'The branch checked out')}">${icon('branch')}${esc(st.branch || '?')}</span>${st.dirty ? `<span class="chip small tone-warn" title="In your checkout; a task's own worktree does not have them">${plural(st.dirty, 'uncommitted change')}</span>` : ''}${st.sync && st.sync.behind ? `<span class="chip small tone-warn" title="Against origin/${esc(x.baseBranch)}, as last fetched">${st.sync.behind} behind</span>` : ''}`;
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

  /** A card's name on the Integrations page, as the button that opens or folds the card. */
  function integrationHead({ key, glyph, name }: IntegrationHeadArgs) {
    const open = integrationOpen(key);
    return `<h3><button class="integ-fold" data-action="integ-fold" data-key="${key}" aria-expanded="${open}" title="${open ? 'Fold' : 'Open its settings'}">${icon('chevron', 'chev')}${icon(glyph)}${esc(name)}</button></h3>`;
  }

  /** Bitbucket Cloud, on the Integrations page: the API token its repos' pull requests are opened with. */
  function bitbucketSection(s: SettingsData) {
    const b = s.bitbucket;
    const open = integrationOpen('bitbucket');
    return `<section class="card settings-card integ-card" id="sec-bitbucket">${integrationHead({ key: 'bitbucket', glyph: 'pr', name: 'Bitbucket Cloud' })}
      ${b.connected ? `<div class="tool-check ok">${icon('check')}<b>Opening pull requests</b><span>with the API token ${open ? 'below' : 'saved here'}, for repos whose origin is on bitbucket.org</span></div>` : `<div class="tool-check">${icon('info')}<b>Opening pull requests</b><span>not set up: needed only for repos on bitbucket.org (GitHub uses gh, GitLab glab)</span></div>`}
      ${open ? `<p class="muted small">Bitbucket has no CLI like gh, so Claudestrator opens its pull requests over Bitbucket's API, with an Atlassian API token with Bitbucket's scopes (pull requests: read and write; repositories and your account: read). It is kept in ${SECRET_STORE}, and no agent gets it. Create one at <a data-href="https://id.atlassian.com/manage-profile/security/api-tokens">id.atlassian.com</a>.</p>
      <div class="field-row">
        <label class="field"><span>Email <span class="muted">empty = the Jira email</span></span><input id="bb-email" class="input" value="${esc(b.email)}" placeholder="${esc(s.atlassian.email || 'you@acme.com')}"></label>
        <label class="field"><span>API token ${b.hasToken ? '<span class="badge tone-ok">saved</span>' : b.fromEnv ? '<span class="chip small">from env</span>' : ''}</span><input id="bb-token" class="input mono" type="password" placeholder="${b.hasToken ? '•••••••• (leave empty to keep)' : 'paste the token'}"></label>
      </div>
      <div class="row"><button class="btn primary sm" data-action="bb-save">${icon('check')}Save</button><button class="btn sm" data-action="bb-test" ${b.connected ? '' : 'disabled'}>${icon('zap')}Test connection</button>${b.hasToken ? `<button class="btn ghost sm danger" data-action="bb-forget">Forget token</button>` : ''}</div>` : ''}
    </section>`;
  }

  /** What the Telegram bot's state says, as the card's status line: null when there is nothing wrong to say. */
  function telegramTrouble(t: TelegramSettings, bot: string): string | null {
    if (t.state === 'rejected') return 'Telegram does not know the saved token: copy it again from @BotFather';
    if (t.state === 'conflict') return `Something else polls ${bot} (another computer, or another program with its token), so Claudestrator does not`;
    return null;
  }

  /** What each tunnel needs before the phone reaches the dashboard. */
  const TUNNEL_NEEDS: Record<TunnelChoice, string> = {
    cloudflared: 'cloudflared must be installed (<code>brew install cloudflared</code>)',
    ngrok: 'ngrok must be installed (<code>brew install ngrok</code>), up to date and signed in (<code>ngrok config add-authtoken</code>)',
    ssh: 'your server must let <code>ssh</code> in with a key, and its web server must serve your address from the port below',
  };

  /** Your own server, for the ssh tunnel: where ssh goes, the address, the port; and what to set up there once. */
  function serverFields(s: ServerTunnel) {
    const host = (() => {
      try {
        return new URL(s.url).host;
      } catch {
        return 'cs.example.com';
      }
    })();
    return `<div class="field-row three">
        <label class="field"><span>SSH host <span class="muted">user@host, or a Host of ~/.ssh/config</span></span><input id="tg-ssh-host" class="input mono" value="${esc(s.host)}" placeholder="root@203.0.113.5"></label>
        <label class="field"><span>Address</span><input id="tg-ssh-url" class="input mono" value="${esc(s.url)}" placeholder="https://cs.example.com"></label>
        <label class="field"><span>Port on the server</span><input id="tg-ssh-port" class="input mono" type="number" min="1024" max="65535" value="${s.port}"></label>
      </div>
      <div class="row"><button class="btn primary sm" data-action="tg-ssh-save">${icon('check')}Save the server</button></div>
      <p class="muted small">Claudestrator keeps <code>ssh -N -R 127.0.0.1:${s.port}:127.0.0.1:…</code> open to the server, and opens it again when it drops. ssh must let you in with a key, without a password: run <code>ssh ${esc(s.host || 'user@host')}</code> once in a terminal to accept the server's key. On the server, point the address's DNS at it, open ports 80 and 443, and let a web server with a certificate proxy the address to the port, e.g. Caddy (it gets the certificate itself):</p>
      <pre class="log small">${esc(`${host} {\n  reverse_proxy 127.0.0.1:${s.port}\n}`)}</pre>
      <p class="muted small">No domain? <code>&lt;your-ip-with-dashes&gt;.sslip.io</code> resolves to your server and gets a certificate too. The encryption ends on your server, so only you see what passes.</p>`;
  }

  /** Telegram, on the Integrations page: a bot that brings your tasks' questions to your phone, paired with you alone. */
  function telegramSection(s: SettingsData) {
    const t = s.telegram;
    const open = integrationOpen('telegram');
    const bot = t.bot ? `@${t.bot}` : 'the bot';
    const trouble = t.hasToken ? telegramTrouble(t, bot) : null;
    const status = !t.hasToken
      ? `<div class="tool-check">${icon('info')}<b>Your phone</b><span>not set up: a Telegram bot of yours brings your tasks' questions to your phone, with the answers as buttons</span></div>`
      : trouble
        ? `<div class="tool-check bad">${icon('alert')}<b>Your phone</b><span>${esc(trouble)}</span></div>`
        : t.paired
          ? `<div class="tool-check ok">${icon('check')}<b>Your phone</b><span>${esc(bot)} answers ${esc(t.paired)}${t.state === 'elsewhere' ? ', from another Claudestrator window or the background engine' : ''}</span></div>`
          : `<div class="tool-check">${icon('info')}<b>Your phone</b><span>${esc(bot)} is ready: pair your phone ${open ? 'below' : 'in its settings'}</span></div>`;
    // The dashboard on the phone: known only to the process that polls the bot (another one serves it otherwise).
    const app = t.hasToken && !trouble && t.paired && t.state === 'polling'
      ? t.app
        ? `<div class="tool-check ok">${icon('check')}<b>The dashboard on your phone</b><span>the menu button of ${esc(bot)} opens it, and each message has an Open button</span></div>`
        : `<div class="tool-check">${icon('info')}<b>The dashboard on your phone</b><span>not reachable yet: ${TUNNEL_NEEDS[t.tunnel]}. What went wrong shows as a notice</span></div>`
      : '';
    const until = t.code ? new Date(t.code.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
    const pairing = !t.hasToken
      ? ''
      : t.code
        ? `<div class="banner info">${icon('send')}<div class="grow">Send ${esc(bot)} <code>/start ${esc(t.code.code)}</code> in Telegram, until ${esc(until)}${t.bot ? `, or <a data-href="https://t.me/${esc(t.bot)}?start=${esc(t.code.code)}">open it on this computer</a>` : ''}. Whoever sends it first is the one the bot answers.</div><div class="banner-actions"><button class="btn sm" data-action="tg-refresh">${icon('refresh')}Sent it</button></div></div>`
        : `<div class="row"><button class="btn sm" data-action="tg-pair">${icon('send')}${t.paired ? 'Pair another phone' : 'Pair your phone'}</button>${t.paired ? `<button class="btn ghost sm danger" data-action="tg-unpair">Unpair ${esc(t.paired)}</button>` : ''}</div>`;
    return `<section class="card settings-card integ-card" id="sec-telegram">${integrationHead({ key: 'telegram', glyph: 'send', name: 'Telegram' })}
      ${status}${app}
      ${open ? `<p class="muted small">In Telegram, send <code>/newbot</code> to <a data-href="https://t.me/BotFather">@BotFather</a> and paste the token it gives below; it is kept in ${SECRET_STORE}. Then pair your phone: the bot answers you alone. Its messages carry a task's title, its question and the agent's tool, never a plan, a diff or a command: they pass through Telegram's servers. The dashboard on the phone comes from this computer through the tunnel you choose below, and only you can sign in to it. Both run while Claudestrator does, here or in the background engine.</p>
      <div class="field-row">
        <label class="field"><span>Bot token ${t.hasToken ? '<span class="badge tone-ok">saved</span>' : ''}</span><input id="tg-token" class="input mono" type="password" placeholder="${t.hasToken ? '•••••••• (leave empty to keep)' : '123456789:AAH…'}"></label>
      </div>
      <div class="row"><button class="btn primary sm" data-action="tg-save">${icon('check')}Save</button>${t.hasToken ? `<button class="btn ghost sm danger" data-action="tg-forget">Forget token</button>` : ''}</div>
      ${pairing}
      <label class="field"><span>Tunnel to the phone <span class="muted">Telegram opens the dashboard only from an https address</span></span><select class="input" data-change="tg-tunnel">
        <option value="cloudflared" ${t.tunnel === 'cloudflared' ? 'selected' : ''}>Cloudflare (cloudflared): no account, a new address on each start</option>
        <option value="ngrok" ${t.tunnel === 'ngrok' ? 'selected' : ''}>ngrok: a free account, signed in once with ngrok config add-authtoken</option>
        <option value="ssh" ${t.tunnel === 'ssh' ? 'selected' : ''}>Custom: your own server, over ssh</option>
      </select></label>
      ${t.tunnel === 'ssh' ? serverFields(t.server) : `<p class="muted small">The service ends the encryption at its servers, so what the dashboard shows passes through them readable. With ngrok's free plan the phone shows ngrok's warning page the first time: tap Visit Site.</p>`}` : ''}
    </section>`;
  }

  /** Jira & Confluence, on the Integrations page: how tickets are read, the API token, the projects tasks may come from. */
  function atlassianSection(s: SettingsData, c: ConfigData) {
    const cfg = c.ok ? c.config : null;
    const tag = projectTag(c);
    const open = integrationOpen('atlassian');
    return `<section class="card settings-card integ-card" id="sec-atlassian">${integrationHead({ key: 'atlassian', glyph: 'jira', name: 'Jira & Confluence' })}
      ${s.atlassian.connected ? `<div class="tool-check ok">${icon('check')}<b>Reading tickets</b><span>with the API token ${open ? 'below' : 'saved here'} (Jira REST)</span></div>` : s.atlassian.mcp ? `<div class="tool-check ok">${icon('check')}<b>Reading tickets</b><span>through the MCP server “${esc(s.atlassian.mcp.server)}”, signed in with Claude Code. No token needed; a short read-only agent reads each issue (a few cents).</span></div>` : `<div class="tool-check bad">${icon('alert')}<b>Reading tickets</b><span>not set up: sign in to an Atlassian MCP server below, or add an API token</span></div>`}
      ${open ? `<p class="muted small">An API token (optional with MCP) makes reading instant and free, and lets Claudestrator post Jira comments. It is kept in ${SECRET_STORE}. Create one at <a data-href="https://id.atlassian.com/manage-profile/security/api-tokens">id.atlassian.com</a>.</p>
      <div class="field-row three">
        <label class="field"><span>Site</span><input id="at-site" class="input mono" value="${esc(s.atlassian.site)}" placeholder="acme.atlassian.net"></label>
        <label class="field"><span>Email</span><input id="at-email" class="input" value="${esc(s.atlassian.email)}" placeholder="you@acme.com"></label>
        <label class="field"><span>API token ${s.atlassian.hasToken ? '<span class="badge tone-ok">saved</span>' : s.atlassian.fromEnv ? '<span class="chip small">from env</span>' : ''}</span><input id="at-token" class="input mono" type="password" placeholder="${s.atlassian.hasToken ? '•••••••• (leave empty to keep)' : 'paste the token'}"></label>
      </div>
      <div class="row"><button class="btn primary sm" data-action="at-save">${icon('check')}Save</button><button class="btn sm" data-action="at-test" ${s.atlassian.connected ? '' : 'disabled'}>${icon('zap')}Test connection</button>${s.atlassian.hasToken ? `<button class="btn ghost sm danger" data-action="at-forget">Forget token</button>` : ''}</div>
      <label class="field"><span>Allowed Jira projects ${tag(['jira', 'allowedProjects'])}<span class="muted">empty = any</span></span><input class="input mono" data-change="set-list" data-path="jira.allowedProjects" value="${esc(cfg ? cfg.jira.allowedProjects.join(', ') : '')}" placeholder="CP, OPS"></label>
      ${cfg ? intakeFields(c, cfg.intake) : ''}` : ''}
    </section>`;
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
  }
  /** A colour setting: picked from the palette, or typed as RGB or hex. */
  const colourRow = ({ key, name, value }: ColourRowArgs) => `<div class="input-row colour-row">
    <input type="color" aria-label="Pick ${esc(name)}" title="Pick a colour" data-input="try-color" data-change="set-color" data-key="${key}" value="${esc(value || window.CS.LOOK[key])}">
    <input class="input mono" aria-label="${esc(name[0]!.toUpperCase() + name.slice(1))}, as RGB or hex" data-change="set-color" data-key="${key}" value="${esc(value ? rgbText(value) : '')}" placeholder="As in the colours above">
    ${value !== window.CS.LOOK[key] ? `<button class="btn ghost" data-action="reset-color" data-key="${key}">Reset</button>` : ''}
  </div>`;
  const rgbText = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(', ');

  /** The sections of Settings, in their order on the page: the list on its left jumps to them. */
  const SETTINGS_SECTIONS: readonly (readonly [string, string])[] = [
    ['general', 'How agents work'],
    ...(DESKTOP ? ([['workspace', 'Claudestrator directory'], ['workdirs', 'Work directories']] as const) : ([['workspace', 'Workspace']] as const)),
    ['safety', 'Safety'],
    ['claude', 'Claude Code'],
    ['skills', 'Skills'],
    ['appearance', 'Appearance'],
    ['notifications', 'Notifications'],
    ['config', 'Config files'],
  ];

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
    return `<div class="field"><span>Tasks, their worktrees and logs <span class="muted">${inOrch ? 'in the workspace' : 'in the work directory, out of your repos'}</span></span>
            <div class="input-row"><input class="input mono" value="${esc(root)}" readonly><button class="btn sm" data-action="reveal-state">${icon('folder')}Open</button></div></div>${move}`;
  }

  /** Where Claudestrator works from: in an editor, the folder with the repos; on the desktop, its own directory and the repos it works on. */
  function workspaceSections(s: SettingsData, cfg: ConfigOk['config'] | null) {
    if (!DESKTOP) {
      return `<section class="card settings-card" id="sec-workspace"><h3>${icon('folder')}Workspace</h3>
          <div class="field"><span>Folder with the repos and <code>.claudestrator/</code> <span class="muted">${s.workspaceFolderFrom === 'workspace' ? "set in this workspace's .vscode/settings.json" : s.workspaceFolder ? 'chosen here' : 'the first folder open in VS Code'}</span></span>
            <div class="input-row"><input class="input mono" value="${esc(s.root || '')}" readonly><button class="btn sm" data-action="pick-workspace">${icon('folder')}Browse…</button>${s.workspaceFolder ? '<button class="btn ghost sm" data-action="reset-workspace">Use the open folder</button>' : ''}</div>
            <small class="muted">Repositories can also live elsewhere: add them under Repos &amp; checks.</small></div>
          ${stateField(s)}
        </section>`;
    }
    const root = s.root || '';
    // A repo's path is relative to the directory unless it is absolute (one added from elsewhere on disk).
    const where = (p: string) => (/^([\\/]|[A-Za-z]:)/.test(p) || !root ? p : `${root}/${p}`);
    const repos = cfg ? Object.values(cfg.repos) : [];
    return `<section class="card settings-card" id="sec-workspace"><h3>${icon('folder')}Claudestrator directory</h3>
          <div class="field"><span>Where Claudestrator keeps its config, tasks, plans and reports <span class="muted">${s.workspaceFolderFrom === 'workspace' ? "set in this workspace's .vscode/settings.json" : s.workspaceFolder ? 'chosen here' : 'the default'}</span></span>
            <div class="input-row"><input class="input mono" value="${esc(root)}" readonly><button class="btn sm" data-action="pick-workspace">${icon('folder')}Browse…</button>${s.workspaceFolder ? '<button class="btn ghost sm" data-action="reset-workspace">Use the default</button>' : ''}</div>
            <small class="muted"><code>.claudestrator/config.yaml</code> is the config.</small></div>
          ${stateField(s)}
        </section>
        <section class="card settings-card" id="sec-workdirs"><h3>${icon('repo')}Work directories</h3>
          <p class="muted small">The repositories Claudestrator sees and works in, anywhere on disk. Agents read them; a task changes only the ones its plan names.</p>
          ${repos.length ? repos.map((r) => `<div class="tool-check ok">${icon('repo')}<b>${esc(r.name)}</b><span class="mono">${esc(where(r.path))}</span></div>`).join('') : `<p class="muted small">None yet: add the repositories (or a folder that holds them) agents should work in.</p>`}
          <div class="row"><button class="btn sm" data-action="nav" data-name="repos">${icon('plus')}${repos.length ? 'Add or change…' : 'Add work directories…'}</button></div>
        </section>`;
  }

  /** Where a skill can go, as the Skills section says it. */
  const SKILL_SCOPES = [
    { scope: 'user', label: 'For me', hint: 'every project, in this account' },
    { scope: 'project', label: 'This project', hint: 'its .claude/skills, for the team when committed' },
  ] as const;

  /** A skill, and in each skills folder whether it is there, with what to do about it. */
  function skillHtml(k: SkillView) {
    const place = ({ scope, label, hint }: (typeof SKILL_SCOPES)[number]) => {
      const p = k[scope];
      if (!p) return '';
      const at = `data-name="${esc(k.name)}" data-scope="${scope}"`;
      const state = p.state === 'current' ? `<span class="badge tone-ok">${icon('check')}Added</span>` : p.state === 'differs' ? `<span class="badge tone-warn" title="Not the version this Claudestrator brings: an older one, or changed by hand">${icon('alert')}Another version</span>` : '<span class="badge tone-muted">Not added</span>';
      const actions = p.state === 'absent'
        ? `<button class="btn sm primary" data-action="skill-add" ${at}>${icon('plus')}Add</button>`
        : `${p.state === 'differs' ? `<button class="btn sm primary" data-action="skill-add" ${at} title="Replaces it with this version">${icon('refresh')}Update</button>` : ''}<button class="btn ghost sm" data-action="skill-open" ${at}>${icon('edit')}Open</button><button class="btn ghost sm" data-action="skill-remove" ${at}>${icon('trash')}Remove</button>`;
      return `<div class="skill-place"><div class="skill-where"><b>${label}</b><span class="muted small">${hint}</span><code class="small" title="${esc(p.dir)}">${esc(p.dir.replace(/^\/Users\/[^/]+|^\/home\/[^/]+/, '~'))}</code></div>${state}<span class="skill-actions">${actions}</span></div>`;
    };
    return `<div class="skill-row"><div class="skill-head">${icon('sparkles')}<b>${esc(k.label)}</b><code class="small">${esc(k.name)}</code></div><p class="small">${esc(k.about)}</p>${SKILL_SCOPES.map(place).join('')}</div>`;
  }

  views.settings = {
    s: null,
    c: null,
    k: null,
    async enter(route) {
      $('#view')!.innerHTML = `<div class="page settings-page" data-region="settings"></div>`;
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
      patch(
        'settings',
        `<h1>${icon('gear')}Settings</h1>
        ${!c.ok ? errorsHtml(c.errors) : ''}
        ${warningsHtml(c.warnings)}
        <div class="settings-layout">
        <nav class="settings-nav" aria-label="Settings sections">${SETTINGS_SECTIONS.map(([id, label], i) => `<button class="nav-item ${i ? '' : 'active'}" data-action="settings-jump" data-sec="${id}"><span class="nav-label">${label}</span></button>`).join('')}</nav>
        <div class="settings-sections">
        <section class="card settings-card" id="sec-general"><h3>How agents work</h3>
          <div class="field-row two">
            <label class="field"><span>Language ${tag(['language'])}<span class="muted">of plans, reviews, questions and PR descriptions</span></span>
              <select class="input" data-change="set-language">${langs.map((l) => `<option ${l === lang ? 'selected' : ''}>${esc(l)}</option>`).join('')}<option value="__other">Other…</option></select></label>
            <label class="field"><span>Base branch ${tag(['baseBranch'])}<span class="muted">tasks branch off it; PRs target it</span></span><input class="input mono" data-change="set-value" data-path="baseBranch" value="${esc(cfg ? cfg.baseBranch : 'main')}"></label>
          </div>
          <div class="field"><span>Git ${tag(['git', 'mode'])}<span class="muted">for new tasks</span></span>
            <div class="radio-cards">
              <label class="radio-card ${cfg && cfg.git.mode === 'branch' ? 'on' : ''}"><input type="radio" name="gm" value="branch" data-change="set-git" ${cfg && cfg.git.mode === 'branch' ? 'checked' : ''}><b>${icon('branch')}Branch in your checkout</b><span>Your repos switch to the task branch; they must be clean. One task at a time.</span></label>
              <label class="radio-card ${cfg && cfg.git.mode === 'worktree' ? 'on' : ''}"><input type="radio" name="gm" value="worktree" data-change="set-git" ${cfg && cfg.git.mode === 'worktree' ? 'checked' : ''}><b>${icon('folder')}Worktree per task</b><span>Each task gets its own copy in its project's folder, out of your repos. Your checkouts stay untouched; tasks run in parallel.</span></label>
            </div>
          </div>
          <div class="field-row three">
            <label class="field"><span>Review rounds ${tag(['limits', 'reviewRounds'])}</span><input class="input" type="number" min="0" max="20" data-change="set-number" data-path="limits.reviewRounds" value="${cfg ? cfg.limits.reviewRounds : 2}"><small class="muted">fix rounds before you are asked</small></label>
            <label class="field"><span>Check attempts ${tag(['limits', 'gateAttempts'])}</span><input class="input" type="number" min="1" max="20" data-change="set-number" data-path="limits.gateAttempts" value="${cfg ? cfg.limits.gateAttempts : 3}"><small class="muted">red checks fed back to the agent</small></label>
            <label class="field"><span>Budget per task, $ ${tag(['limits', 'budgetUsd'])}</span><input class="input" type="number" min="0" step="1" data-change="set-number" data-path="limits.budgetUsd" value="${cfg && cfg.limits.budgetUsd !== undefined ? cfg.limits.budgetUsd : ''}" placeholder="no limit"><small class="muted">the task stops when spent; 0: no limit</small></label>
            <label class="field"><span>Tasks at once ${tag(['limits', 'parallelTasks'])}</span><input class="input" type="number" min="1" max="20" step="1" data-change="set-number" data-path="limits.parallelTasks" value="${cfg && cfg.limits.parallelTasks !== undefined ? cfg.limits.parallelTasks : ''}" placeholder="no cap"><small class="muted">more wait for you to resume them</small></label>
          </div>
        </section>

        ${workspaceSections(s, cfg)}

        <section class="card settings-card" id="sec-safety"><h3>${icon('shield')}Safety</h3>
          <p class="muted small">Always enforced: agents never commit, push, switch branches or run destructive git/rm commands, edit files only inside the repo of their step (never Claudestrator's config), never read your keys and credentials, publish nothing, and change nothing through MCP servers unless an agent's tools name the tool. Claudestrator itself never force-pushes, never merges PRs and pushes only after you confirm.</p>
          <label class="check-line"><input type="checkbox" data-change="set-setting" data-key="askPermissions" ${s.askPermissions ? 'checked' : ''}><span><b>Ask me</b> before an agent edits a file or runs a command <span class="muted">(otherwise the rules above decide)</span></span></label>
          <label class="check-line"><input type="checkbox" data-change="set-bool" data-path="policy.draftPrsOnly" ${!cfg || cfg.policy.draftPrsOnly ? 'checked' : ''}><span>Open PRs as drafts only</span></label>
          <label class="check-line"><input type="checkbox" data-change="set-bool" data-path="policy.forbidAiAttribution" ${cfg && cfg.policy.forbidAiAttribution ? 'checked' : ''}><span>No AI attribution (co-author lines, "generated with") in commits and PRs</span></label>
          <label class="check-line"><input type="checkbox" data-change="set-bool" data-path="policy.sandbox" ${!cfg || cfg.policy.sandbox ? 'checked' : ''}><span>Run the agents' commands, the checks and git hooks in the <b>sandbox</b> <span class="muted">(writes only in the step's repos, no keys or credentials, the network below only; macOS, Linux and WSL2)</span></span></label>
          <label class="field"><span>Hosts commands may reach <span class="muted">besides npm, PyPI, Go, crates, RubyGems, Maven, Packagist and GitHub's downloads</span></span><input class="input mono" data-change="set-list" data-path="policy.network" value="${esc(cfg ? cfg.policy.network.join(', ') : '')}" placeholder="npm.acme.corp, *.internal.example"></label>
          <label class="field"><span>Folders commands may also write <span class="muted">build caches, comma-separated</span></span><input class="input mono" data-change="set-paths" data-path="policy.writable" value="${esc(cfg ? cfg.policy.writable.join(', ') : '')}" placeholder="~/.cache/go-build, ~/.gradle/caches"></label>
          <label class="check-line"><input type="checkbox" data-change="set-bool" data-path="policy.localPorts" ${cfg && cfg.policy.localPorts ? 'checked' : ''}><span>Let commands open <b>local ports</b> <span class="muted">(tests that start a server on 127.0.0.1; on macOS they then also reach every service listening on this machine)</span></span></label>
          <label class="check-line"><input type="checkbox" data-change="set-bool" data-path="policy.autoWiden" ${cfg && cfg.policy.autoWiden ? 'checked' : ''}><span>Open the sandbox for a task <b>without asking</b> when an agent is blocked by it <span class="muted">(the hosts it names, build caches, local ports; for that task only, and shown before the push. A host it reaches can be sent your code)</span></span></label>
          <label class="field"><span>Variables checks and git hooks still get <span class="muted">ones that look like credentials and are taken from them otherwise: a test database's URL with its password</span></span><input class="input mono" data-change="set-list" data-path="policy.checkEnv" value="${esc(cfg ? cfg.policy.checkEnv.join(', ') : '')}" placeholder="TEST_DATABASE_URL, TEST_REDIS_URL"></label>
          <label class="field"><span>Changes agents make to a repo's Claude Code and VS Code settings <span class="muted">(.claude/, .mcp.json, .vscode/: no agent writes them, their hooks and servers run outside the sandbox)</span></span><select class="input" data-change="set-value" data-path="policy.protectedChanges">${(
            [['', 'Show them to me, and apply them when I say so'], ['rules', 'Apply rules for agents (.claude/rules/*.md) at once, ask about the rest'], ['off', 'Only show them: I make them myself']] as const
          ).map(([v, label]) => `<option value="${v}" ${(cfg ? cfg.policy.protectedChanges : 'ask') === (v || 'ask') ? 'selected' : ''}>${esc(label)}</option>`).join('')}</select></label>
        </section>

        <section class="card settings-card" id="sec-claude"><h3>${icon('bot')}Claude Code</h3>
          <div class="tool-check ${claude && claude.ok ? 'ok' : 'bad'}">${icon(claude && claude.ok ? 'check' : 'alert')}<b>CLI</b><span>${esc(claude ? (claude.ok ? `${claude.version} · ${claude.path}` : claude.error || 'checking…') : 'checking…')}</span><button class="icon-btn" data-action="recheck" title="Check again">${icon('refresh')}</button></div>
          <div class="field-row two">
            <label class="field"><span>CLI path <span class="muted">empty = found on PATH</span></span><div class="input-row"><input class="input mono" data-change="set-setting" data-key="claudePath" value="${esc(s.claudePath || '')}" placeholder="${esc((claude && claude.path) || 'claude')}"><button class="btn sm" data-action="pick-claude">Browse…</button></div></label>
            <label class="field"><span>Account agents run under <span class="muted">${esc(s.account.sourceText)}</span></span><select class="input" data-change="set-account">
              <option value="" ${s.account.source !== 'setting' ? 'selected' : ''}>Automatic — now ${esc(s.account.email || s.account.label)} (follows ctx-man / VS Code, else ~/.claude)</option>
              ${s.accounts.map((a) => `<option value="${esc(a.dir)}" ${s.account.source === 'setting' && a.current ? 'selected' : ''}>${esc(a.email || a.label)} — ${esc(a.label)}</option>`).join('')}
            </select></label>
          </div>
          <div class="field"><span>Settings agents load</span>
            <div class="row">${['user', 'project', 'local'].map((src) => `<label class="check-line inline"><input type="checkbox" data-change="set-sources" value="${src}" ${(s.settingSources || []).includes(src) ? 'checked' : ''}><span>${src}</span></label>`).join('')}</div>
            <small class="muted"><b>project</b> brings each repo's CLAUDE.md and .claude rules. Leaving out <b>user</b> keeps your personal plugins and hooks out of the pipeline.</small>
          </div>
        </section>

        <section class="card settings-card" id="sec-skills"><h3>${icon('sparkles')}Skills</h3>
          <p class="muted small">Skills Claudestrator brings for Claude Code. Once added, your own Claude Code sessions (in a terminal, or the Claude Code extension) use one when its job comes up. The agents of tasks do not need them.</p>
          ${(this.k || []).map(skillHtml).join('')}
        </section>

        <section class="card settings-card" id="sec-appearance"><h3>${icon('eye')}Appearance</h3>
          <label class="field"><span>Colours</span>
            <select class="input" data-change="set-setting" data-key="colors">
              ${[['custom', 'Your own colour…'], ['graphite', 'Graphite'], ['slate', 'Slate'], ['warm', 'Warm'], ...(DESKTOP ? [] : [['editor', "Same as the editor's theme"]])].map(([v, l]) => `<option value="${v}" ${s.colors === v ? 'selected' : ''}>${l}</option>`).join('')}
            </select>
          </label>
          ${s.colors === 'custom' ? `<div class="field"><span>Your colour</span>${colourRow({ key: 'themeColor', name: "the page's colour", value: s.themeColor })}<small class="muted">The page is drawn in shades of it. How bright they are is up to the dark or light theme, so that text stays readable.</small></div>` : ''}
          <p class="muted small">Dark or light follows ${DESKTOP ? "your system's" : "the editor's"} theme.</p>
          <div class="field"><span>Buttons</span>
            ${colourRow({ key: 'buttonColor', name: "the buttons' colour", value: s.buttonColor })}
            <div class="row button-sample" aria-hidden="true"><span class="btn sm primary">Start</span><span class="btn sm primary you">Approve plan</span><span class="btn sm">Edit</span></div>
            <small class="muted">RGB (61, 126, 255) or hex (#3d7eff); empty: as in the colours above. The text on a button turns dark or light to stay readable. What deletes or warns keeps its own colour.</small>
          </div>
        </section>

        <section class="card settings-card" id="sec-notifications"><h3>${icon('bell')}Notifications</h3>
          <select class="input" data-change="set-setting" data-key="notifications">
            ${[['all', 'When a task needs you, finishes or fails'], ['needsYou', 'Only when a task needs you'], ['off', 'Never']].map(([v, l]) => `<option value="${v}" ${s.notifications === v ? 'selected' : ''}>${l}</option>`).join('')}
          </select>
          <label class="field"><span>Sound</span>
            <select class="input" data-change="set-setting" data-key="sound">
              ${[['off', 'No sound'], ['needsYou', 'When a task needs you'], ['all', 'When a task needs you or finishes']].map(([v, l]) => `<option value="${v}" ${s.sound === v ? 'selected' : ''}>${l}</option>`).join('')}
            </select>
          </label>
          <p class="muted small">The dashboard plays it while it is open, also behind other windows, once you have clicked in it.</p>
        </section>

        <section class="card settings-card" id="sec-config"><h3>${icon('file')}Config files</h3>
          <p class="muted small">Layers, each overriding the one before field by field: built-in defaults → your user config → this workspace's config.</p>
          <div class="row"><button class="btn sm" data-action="open-config">${icon('edit')}Workspace config.yaml</button><button class="btn ghost sm" data-action="open-user-config">${icon('user')}User config.yaml</button></div>
        </section>
        </div>
        </div>`
      );
    },
    actions: {
      'reset-color': async (el) => {
        if (await save({ method: 'updateSetting', params: { key: el.dataset.key, value: window.CS.LOOK[el.dataset.key as keyof PageLook] } })) views.settings.load();
      },
      'pick-workspace': async () => {
        const dir = await attempt('pickWorkspace');
        if (!dir) return;
        toast(`${DESKTOP ? 'Claudestrator directory' : 'Workspace'}: ${dir}`, 'ok');
        await window.CS.loadOverview();
        views.settings.load();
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
        for (const b of $$('.settings-nav .nav-item')) b.classList.toggle('active', b === el);
        $(`#sec-${el.dataset.sec}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      },
    },
    inputs: {
      // While the picker is open the page shows the colour; it is saved as the picker closes.
      'try-color': (el) => (el.dataset.key === 'buttonColor' ? window.CS.setButtons(el.value) : window.CS.setColors({ colors: 'custom', themeColor: el.value, buttonColor: '' })),
    },
    changes: {
      'set-language': async (el) => {
        const value = el.value;
        if (value === '__other') {
          el.insertAdjacentHTML('afterend', '<input class="input" data-change="set-value" data-path="language" placeholder="e.g. Czech" autofocus>');
          const input = el.nextElementSibling;
          if (input instanceof HTMLElement) input.focus();
          return;
        }
        if (await save({ method: 'setValue', params: { keyPath: ['language'], value: value === 'English' ? undefined : value } })) views.settings.load();
      },
      'set-value': async (el) => {
        const keyPath = el.dataset.path.split('.');
        if (await save({ method: 'setValue', params: { keyPath, value: el.value.trim() || undefined } })) views.settings.load();
      },
      'set-number': async (el) => {
        const keyPath = el.dataset.path.split('.');
        const raw = el.value.trim();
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
      'set-git': async (el) => {
        if (await save({ method: 'setValue', params: { keyPath: ['git', 'mode'], value: el.value === 'branch' ? undefined : el.value }, ok: `New tasks use ${el.value === 'branch' ? 'branches in your checkouts' : 'worktrees'}` })) views.settings.load();
      },
      'set-setting': async (el) => {
        const value = el.type === 'checkbox' ? el.checked : el.value.trim();
        if (await save({ method: 'updateSetting', params: { key: el.dataset.key, value } })) views.settings.load();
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
  }
  const MCP_INSTALLED: McpLabel = { label: 'Configured', hint: 'not checked yet, disabled, or waiting for approval' };
  const MCP_STATE: Record<string, McpLabel> = {
    connected: { label: 'Connected', hint: 'working' },
    installed: MCP_INSTALLED,
    needs_auth: { label: 'Needs sign-in', hint: 'the login expired or never happened' },
    failed: { label: 'Error', hint: 'cannot connect' },
  };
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
    render() {
      const m = this.m;
      if (!m) return;
      const sorted = [...m.servers].sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name));
      // The servers you hid are listed apart, folded, and counted nowhere.
      const servers = sorted.filter((x) => !m.hidden.includes(x.name));
      const hidden = sorted.filter((x) => m.hidden.includes(x.name));
      const hiddenOpen = Boolean(S.ui.mcpHiddenOpen);
      const count = (st: string) => servers.filter((x) => x.state === st).length;
      patch(
        'mcp',
        `<div class="page-head"><div><h1>${icon('plug')}Integrations</h1>
          <p class="lead">Tickets, docs and tools the agents can reach: Jira and Confluence, and the MCP servers Claude Code loads for your account; Bitbucket, where pull requests open; and Telegram, which brings your tasks' questions to your phone. The check runs <code>claude mcp list</code>, which contacts every server.</p>
          ${m.account ? `<div class="acc-line">${icon('user')}Account <b>${esc(m.account.email || m.account.label)}</b><span class="muted small">${esc(m.account.shownDir.replace(/^\/Users\/[^/]+/, '~'))} · ${esc(m.account.sourceText)}</span><button class="link small" data-action="open-account-menu">Switch account</button></div>` : ''}</div>
          <div class="row"><span class="muted small">${m.checking ? '<span class="spinner xs"></span> checking…' : m.checkedAt ? `checked ${ago(m.checkedAt)}` : ''}</span><button class="btn" data-action="mcp-refresh" ${m.checking ? 'disabled' : ''}>${icon('refresh')}Check again</button></div></div>
        ${this.s && this.c ? `<h3 class="section-title">Tickets</h3>${atlassianSection(this.s, this.c)}<h3 class="section-title">Pull requests</h3>${bitbucketSection(this.s)}<h3 class="section-title">Phone</h3>${telegramSection(this.s)}` : ''}
        <h3 class="section-title">MCP servers</h3>
        <div class="mcp-legend">
          <span><span class="mcp-dot s-connected"></span>connected · ${count('connected')}</span>
          <span><span class="mcp-dot s-installed"></span>configured, not checked · ${count('installed')}</span>
          <span><span class="mcp-dot s-failed"></span>error or needs sign-in · ${count('failed') + count('needs_auth')}</span>
        </div>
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
        <button class="btn ghost sm" data-action="eff-menu" aria-haspopup="menu" title="${esc(using.length ? `Used by ${using.map((a) => a.name).join(', ')}` : 'No agent uses it')}">${icon('users')}${label}<span class="sc-caret">▾</span></button>
        <div class="menu mcp-agents-menu" role="menu">
          <div class="menu-title">Agents that use ${esc(server)}</div>
          ${c.agents.map(item).join('')}
          <div class="menu-note muted small">${icon('info')}An agent without the tick does not see its tools.</div>
        </div>
      </span>`;
    },
    row(x, { checking, hidden }) {
      const st = MCP_STATE[x.state] || MCP_INSTALLED;
      const detailText = x.disabled ? 'disabled for this project' : x.pending ? 'waiting for your approval in Claude Code' : x.detail && x.detail.toLowerCase() !== st.label.toLowerCase() ? x.detail : '';
      const label = x.missing ? 'Not loaded' : st.label;
      const plugin = x.name.startsWith('plugin:') ? x.name.split(':')[1] : null;
      const bad = !hidden && (x.state === 'failed' || x.state === 'needs_auth');
      const login = x.login;
      const opened = this.details[x.name];
      return `<div class="mcp-row s-${x.state}">
        <div class="mcp-main">
          <span class="mcp-dot s-${x.state} ${checking && x.state === 'installed' ? 'checking' : ''}" title="${esc(`${st.label}: ${st.hint}`)}"></span>
          <span class="mcp-name">${esc(x.name)}</span>${plugin ? `<span class="muted small" title="Claude Code loads this server from an installed plugin; it is not part of this VS Code extension">from the Claude Code plugin “${esc(plugin)}”</span>` : ''}
          <span class="chip small">${esc(x.scope)}</span>
          ${x.transport ? `<span class="chip small mono">${esc(x.transport)}</span>` : ''}
          ${x.target ? `<span class="mcp-target" title="${esc(x.target)}">${esc(x.target)}</span>` : ''}
          <span class="mcp-state s-${x.state} ${x.missing ? 'missing' : ''}">${esc(label)}${detailText ? `<span class="muted"> · ${esc(detailText)}</span>` : ''}</span>
          <span class="mcp-actions">
            ${x.canLogin ? (login ? `<button class="btn sm" data-action="mcp-show-login" data-name="${esc(x.name)}">${icon('terminal')}Show terminal</button><button class="btn ghost sm" data-action="mcp-cancel" data-name="${esc(x.name)}">${icon('x')}Cancel</button>` : `<button class="btn ${bad ? 'primary' : 'ghost'} sm" data-action="mcp-login" data-name="${esc(x.name)}" title="Runs claude mcp login: the provider's sign-in page opens in your browser">${icon('key')}${x.state === 'connected' ? 'Sign in again' : 'Sign in'}</button>`) : ''}
            ${this.agentsMenu(x.name)}
            <button class="btn ghost sm" data-action="mcp-details" data-name="${esc(x.name)}">${icon(opened ? 'x' : 'info')}${opened ? 'Hide details' : 'Details'}</button>
            <button class="btn ghost sm" data-action="mcp-hide" data-name="${esc(x.name)}" data-hidden="${hidden ? '0' : '1'}" title="${hidden ? 'Show it, and count its errors again' : 'Hide it: its errors count in no warning. The agents still have it.'}">${icon(hidden ? 'eye' : 'eyeOff')}${hidden ? 'Show' : 'Hide'}</button>
          </span>
        </div>
        ${login ? `<div class="mcp-login"><span class="spinner xs"></span> A terminal is running <code>claude mcp login ${esc(x.name)}</code>. Finish the sign-in in the browser it opens; if the terminal asks for the redirect URL, paste it there. The list checks again when it is done.</div>` : ''}
        ${opened ? `<pre class="log small">${esc(opened === true ? 'Loading…' : opened)}</pre>` : ''}
      </div>`;
    },
    changes: {
      'set-list': async (el) => {
        const value = el.value.split(/[\s,]+/).filter(Boolean);
        if (await save({ method: 'setValue', params: { keyPath: el.dataset.path.split('.'), value: value.length ? value : undefined } })) views.mcp.load();
      },
      'tg-tunnel': async (el) => {
        const via = el.value === 'ssh' ? 'your server' : el.value === 'ngrok' ? 'ngrok' : 'cloudflared';
        if (await save({ method: 'updateSetting', params: { key: 'telegramTunnel', value: el.value }, ok: `The dashboard reaches your phone through ${via} now` })) views.mcp.load();
      },
      // The default (in data-key) is written as no setting at all.
      'set-intake': async (el) => {
        if (await save({ method: 'setValue', params: { keyPath: el.dataset.path.split('.'), value: el.value === el.dataset.key ? undefined : el.value }, ok: 'Tickets read over MCP use it from the next task' })) views.mcp.load();
      },
    },
    actions: {
      'at-save': async () => {
        const token = $<HTMLInputElement>('#at-token')!.value.trim();
        if (await save({ method: 'saveAtlassian', params: { site: $<HTMLInputElement>('#at-site')!.value, email: $<HTMLInputElement>('#at-email')!.value, ...(token && { token }) } })) views.mcp.load();
      },
      'at-forget': async () => {
        if (await save({ method: 'saveAtlassian', params: { site: $<HTMLInputElement>('#at-site')!.value, email: $<HTMLInputElement>('#at-email')!.value, token: '' }, ok: 'Token removed' })) views.mcp.load();
      },
      'bb-save': async () => {
        const token = $<HTMLInputElement>('#bb-token')!.value.trim();
        if (await save({ method: 'saveBitbucket', params: { email: $<HTMLInputElement>('#bb-email')!.value, ...(token && { token }) } })) views.mcp.load();
      },
      'bb-forget': async () => {
        if (await save({ method: 'saveBitbucket', params: { email: $<HTMLInputElement>('#bb-email')!.value, token: '' }, ok: 'Token removed' })) views.mcp.load();
      },
      'tg-save': async () => {
        const token = $<HTMLInputElement>('#tg-token')!.value.trim();
        if (!token) return toast('Paste the token @BotFather gave you', 'warn');
        if (await save({ method: 'saveTelegram', params: { token } })) views.mcp.load();
      },
      'tg-forget': async () => {
        if (await save({ method: 'saveTelegram', params: { token: '' }, ok: 'Token removed: the bot stops' })) views.mcp.load();
      },
      'tg-pair': async () => {
        if (await save({ method: 'telegramPair', params: undefined, ok: null })) views.mcp.load();
      },
      'tg-unpair': async () => {
        if (await save({ method: 'telegramUnpair', params: undefined, ok: 'The bot answers no one now' })) views.mcp.load();
      },
      'tg-refresh': async () => {
        await views.mcp.load();
      },
      'tg-ssh-save': async () => {
        const host = $<HTMLInputElement>('#tg-ssh-host')!.value.trim();
        const url = $<HTMLInputElement>('#tg-ssh-url')!.value.trim();
        const port = Number($<HTMLInputElement>('#tg-ssh-port')!.value);
        for (const [key, value] of [['telegramTunnelHost', host], ['telegramTunnelUrl', url], ['telegramTunnelPort', port]] as const) {
          if (!(await save({ method: 'updateSetting', params: { key, value }, ok: null }))) return;
        }
        toast('Saved: the tunnel to your server starts', 'ok');
        views.mcp.load();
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
      'mcp-hide': async (el) => {
        if ((await attempt('setMcpHidden', { name: el.dataset.name, hidden: el.dataset.hidden === '1' })) === undefined) return;
        // The rail's warning and the nav badge count the shown servers only.
        await views.mcp.refresh!();
      },
      'integ-fold': (el) => {
        const key = el.dataset.key ?? '';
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
