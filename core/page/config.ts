// Agents & pipeline, repos & checks, settings. Every change is written to .claudestrator/config.yaml
// (comments kept) and applies to the next agent run; tasks already running keep their frozen pipeline.

type ConfigOk = Extract<ConfigData, { ok: true }>;

interface AgentsView extends View {
  c: ConfigData | null;
  open: Record<string, boolean>;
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
  gates: GateConfig[];
}

interface ReposView extends View {
  r: ReposData | null;
  drafts: Record<string, RepoDraft>;
  results: Record<string, RepoGates>;
  picked: PickedRepos | null;
  /** Repos whose editor is open under their row (one with unsaved changes stays open). */
  open: Record<string, boolean>;
  load(): Promise<void>;
  draft(name: string): RepoDraft;
  render(): void;
  repoRow(x: RepoView): string;
  repoCard(x: RepoView): string;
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

/** What a plugin's card has in its *Review pull requests*: the links as typed, the choices, and what the last start did. */
interface ReviewForm {
  text: string;
  /** Null until one is picked: the scenario the plugin's trigger starts, else its first. */
  scenario: string | null;
  once: boolean;
  busy: boolean;
  results: ReviewStart[];
}

/** The Plugins page: the libraries of agents and scenarios this project and you use, each to turn on or off. */
interface PluginsView extends View {
  c: ConfigData | null;
  /** By the plugin's file. */
  reviews: Record<string, ReviewForm>;
  /** The reviews plugins run by themselves on this machine, as last read; null before the first look. */
  runs: PluginRunView[] | null;
  /** The run whose log shows, what of it was read, and where the next look starts. */
  watching: { id: string; text: string; next: number | null } | null;
  /** The next read of the runs (and the log watched), while the page shows. */
  timer: ReturnType<typeof setTimeout> | null;
  /** Counts the page's entries and leaves: a wait that ends after a leave finds another number and goes no further. */
  entered: number;
  /** The read under way: reads take turns, so two never add the same part of a log. */
  reading: Promise<void>;
  load(): Promise<void>;
  render(): void;
  /** Reads the runs, and the log watched, after any read under way. */
  loadRuns(): Promise<void>;
  readRuns(): Promise<void>;
  renderRuns(): void;
}

// Merges into `Views` of globals.d.ts, which is where the shell reads these screens.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
interface Views {
  plugins: PluginsView;
  agents: AgentsView;
  repos: ReposView;
  sync: SyncView;
  settings: SettingsView;
  mcp: McpView;
}

interface EffortOptionsArgs {
  current: string | undefined;
  actual: Effective;
  supported: string[] | null;
}

interface SaveArgs<M extends keyof Rpc> {
  method: M;
  params: Rpc[M]['params'];
  ok?: string | null | undefined;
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
  const { call, attempt, toast, icon, esc, $, $$, plural, warnTip, OUTPUT_INFO, SCENARIO_INFO, agentColor, views, patch, outlineHtml, dur, ago, EFFORT_LABEL, modelChoices, libraryMove, S, persist, servicesWaitHtml, go } = window.CS;
  const REPORT_SCENARIOS = ['readiness', 'audit'];
  const EFFORT_HINT: Record<string, string> = { '': 'the model\'s default', low: 'fastest, cheapest', medium: 'balanced', high: 'thorough', xhigh: 'very thorough', max: 'deepest, slowest' };
  const ALL_EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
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

  /**
   * Effort choices with the real default spelled out ("Default — medium"), limited to what the model supports.
   * `actual` is what the agent runs with today, as the CLI reported it.
   */
  function effortOptions({ current, actual, supported }: EffortOptionsArgs) {
    const levels = supported && supported.length ? ALL_EFFORTS.filter((e) => supported.includes(e) || e === current) : ALL_EFFORTS;
    const def = actual.defaultEffort;
    return [
      `<option value="" ${!current ? 'selected' : ''}>${esc(def ? `Default — ${def}` : actual.model ? 'Default — no effort for this model' : 'Default (checking…)')}</option>`,
      ...levels.map((e) => `<option value="${e}" ${e === current ? 'selected' : ''}>${esc(`${EFFORT_LABEL[e]} — ${EFFORT_HINT[e]}`)}</option>`),
    ].join('');
  }

  function errorsHtml(errors: readonly string[]) {
    return `<div class="banner error">${icon('alert')}<div class="grow"><b>The config has errors:</b><ul>${errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul></div><div class="banner-actions"><button class="btn sm" data-action="open-config">Open config.yaml</button></div></div>`;
  }
  const warningsHtml = (warnings: readonly string[] | undefined) => (warnings && warnings.length ? `<div class="page-warn">${warnTip(warnings)}</div>` : '');

  /** Sends a change; `ok` is the toast on success, `null` for none. Resolves to whether it went through. */
  async function save<M extends keyof Rpc>({ method, params, ok = 'Saved' }: SaveArgs<M>) {
    const r = await attempt(method, params, ok);
    return r !== undefined;
  }

  /** The items whose checkbox (its `data-i` is the item's index) is ticked. */
  function ticked<T extends object>(checkboxes: string, list: readonly T[]): T[] {
    return $$<HTMLInputElement>(checkboxes)
      .filter((c) => c.checked)
      .flatMap((c) => {
        const item = list[Number(c.dataset.i)];
        return item ? [item] : [];
      });
  }

  // ---------- plugins ----------

  const SEVERITY_NAMES = ['blocker', 'major', 'minor'];

  /** A setting's value in words: the plugin's own, next to yours. */
  const settingText = (v: unknown): string => (v === undefined ? 'not set' : v === true ? 'on' : v === false ? 'off' : Array.isArray(v) ? v.join(', ') : String(v));

  /** A setting of a plugin's form, as its type shows it; a change is kept in the config that lists the plugin. */
  function pluginSetting(l: LibraryView, s: PluginSettingView) {
    const data = `data-file="${esc(l.file)}" data-path="${esc(s.path)}" data-kind="${esc(s.type)}"`;
    const v = s.value;
    let input = '';
    if (s.type === 'boolean') input = `<label class="switch"><input type="checkbox" data-change="plugin-setting" ${data} ${v === true ? 'checked' : ''} aria-label="${esc(s.label)}"><span class="track"></span></label>`;
    else if (s.type === 'number') input = `<input class="input sm" type="number" data-change="plugin-setting" ${data} value="${typeof v === 'number' ? v : ''}" aria-label="${esc(s.label)}">`;
    else if (s.type === 'severities') {
      const on = Array.isArray(v) ? v : [];
      input = `<span class="plugin-sevs">${SEVERITY_NAMES.map((sev) => `<label class="check-line inline"><input type="checkbox" data-change="plugin-setting" ${data} value="${sev}" ${on.includes(sev) ? 'checked' : ''}>${sev}</label>`).join('')}</span>`;
    } else if (s.type === 'model' || s.type === 'effort' || s.type === 'choice') {
      const choices: [string, string][] = s.type === 'choice' ? (s.options ?? []).map((o) => [o, o]) : s.type === 'effort' ? ALL_EFFORTS.map((e) => [e, `${EFFORT_LABEL[e]} — ${EFFORT_HINT[e]}`]) : modelChoices(S.overview && S.overview.defaults).filter(([id]) => id !== 'inherit');
      const cur = typeof v === 'string' ? v : '';
      const all = cur && !choices.some(([id]) => id === cur) ? [[cur, cur] as [string, string], ...choices] : choices;
      input = `<select class="input sm" data-change="plugin-setting" ${data} aria-label="${esc(s.label)}">${cur ? '' : '<option value="" selected>not set</option>'}${all.map(([id, name]) => `<option value="${esc(id)}" ${id === cur ? 'selected' : ''}>${esc(name)}</option>`).join('')}</select>`;
    } else input = `<input class="input sm" data-change="plugin-setting" ${data} value="${esc(typeof v === 'string' ? v : '')}" aria-label="${esc(s.label)}">`;
    const base = s.own ? `<small class="muted">The plugin's own: ${esc(settingText(s.own.base))}</small>` : '';
    const reset = s.own ? `<button class="btn ghost sm" data-action="plugin-setting-reset" data-file="${esc(l.file)}" data-path="${esc(s.path)}" title="Back to the plugin's own value" aria-label="Reset ${esc(s.label)}">${icon('refresh')}</button>` : '';
    return `<div class="plugin-setting"><span>${esc(s.label)}${s.help ? `<small class="muted">${esc(s.help)}</small>` : ''}${base}</span><span class="plugin-value">${input}${reset}</span></div>`;
  }

  /** What a plugin's manifest says: what it needs and this build lacks, what starts it, and its settings. */
  function pluginManifest(l: LibraryView) {
    const p = l.plugin;
    if (!p) return '';
    const missing = p.missing.length ? `<p class="plugin-status warn">${icon('alert')}Needs what this Claudestrator cannot do (${esc(p.missing.join(', '))}): update Claudestrator. Until then none of its agents or scenarios load.</p>` : '';
    const triggers = p.triggers.length
      ? `<div><h4 class="sc-list-head">Starts</h4><ul class="plugin-list">${p.triggers.map((t) => `<li>when a pull request is opened${t.drafts ? ', drafts too' : ''}: <span class="mono">${esc(t.scenario)}</span></li>`).join('')}</ul><p class="muted small">Its hook starts it (<code>claudestrator start … --once</code>); Claudestrator watches nothing by itself.</p></div>`
      : '';
    const settings = p.settings.length ? `<div><h4 class="sc-list-head">Settings</h4><div class="plugin-settings">${p.settings.map((s) => pluginSetting(l, s)).join('')}</div><p class="muted small">What you change is kept in ${l.scope === 'user' ? 'your <code>~/.claudestrator/config.yaml</code>' : "this project's <code>config.yaml</code>"}; the plugin's own file stays as it is.</p></div>` : '';
    return `${missing}${triggers || settings ? `<div class="plugin-holds">${settings}${triggers}</div>` : ''}`;
  }

  const reviewForm = (file: string): ReviewForm => (views.plugins.reviews[file] ??= { text: '', scenario: null, once: false, busy: false, results: [] });

  /** The plugin's scenarios that take a pull request, and the one its form starts. */
  function reviewScenarios(l: LibraryView, c: ConfigData): { ids: string[]; picked: string | undefined } {
    const ids = c.ok && l.enabled ? l.scenarios.filter((id) => c.prScenarios.includes(id)) : [];
    const wanted = [reviewForm(l.file).scenario, ...(l.plugin?.triggers ?? []).map((t) => t.scenario)];
    return { ids, picked: wanted.find((id): id is string => id !== null && ids.includes(id)) ?? ids[0] };
  }

  /** What became of one link: its task, or why there is none. */
  function reviewResult(r: ReviewStart): string {
    const name = `<span class="mono">${esc(r.ref ?? r.link)}</span>`;
    if (!r.started) return `<li class="plugin-status warn">${icon('alert')}<span>${name}: ${esc(r.error)}</span></li>`;
    const { taskId, created, skipped } = r.started;
    const what = skipped === 'running' ? 'already under review' : skipped === 'reviewed' ? 'this commit was reviewed' : created ? 'started' : 'goes on';
    return `<li>${icon('check')}<span>${name}: ${what}, <a data-action="open-task" data-id="${esc(taskId)}">${esc(taskId)}</a></span></li>`;
  }

  /** Starts the plugin's review on pull requests by their links; nothing for a plugin with no scenario that takes one. */
  function pluginReview(l: LibraryView, c: ConfigData) {
    const { ids, picked } = reviewScenarios(l, c);
    if (!c.ok || !picked || !window.CS.phoneMay('startReviews')) return '';
    const f = reviewForm(l.file);
    const data = `data-file="${esc(l.file)}"`;
    const label = (id: string): string => esc(c.config.custom[id]?.label ?? id);
    return `<div class="plugin-review">
      <h4 class="sc-list-head">Review pull requests</h4>
      <textarea class="input" rows="3" data-input="plugin-links" ${data} placeholder="Links to pull requests, one a line" aria-label="Links to pull requests for ${esc(l.label)}" ${f.busy ? 'disabled' : ''}>${esc(f.text)}</textarea>
      <div class="row">
        ${ids.length > 1 ? `<select class="input sm" data-change="plugin-review-scenario" ${data} aria-label="Scenario">${ids.map((id) => `<option value="${esc(id)}" ${id === picked ? 'selected' : ''}>${label(id)}</option>`).join('')}</select>` : `<span class="muted small">${label(picked)}</span>`}
        <label class="check-line inline" title="Leaves be a pull request this scenario reviews now, or reviewed at the commit it is at"><input type="checkbox" data-change="plugin-review-once" ${data} ${f.once ? 'checked' : ''}>Skip what was reviewed</label>
        <button class="btn primary sm" data-action="plugin-review" ${data} ${f.busy ? 'disabled' : ''}>${f.busy ? '<span class="spinner xs"></span>Starting' : `${icon('play')}Start`}</button>
      </div>
      ${f.results.length ? `<ul class="plugin-list plugin-review-results">${f.results.map(reviewResult).join('')}</ul>` : ''}
    </div>`;
  }

  const pluginOpen = (file: string): boolean => Boolean(S.ui.pluginsOpen && S.ui.pluginsOpen[file]);

  /** Where a plugin's own reviews are drawn in its tile, by its manifest's name. */
  const runsRegion = (name: string): string => `plugin-runs-${name.replace(/[^\w-]/g, '_')}`;

  /**
   * A plugin as one tile: on or off, its name, what it holds and where it is listed; one with a manifest, the reviews
   * it runs by itself. Opened, it shows the rest: its file, its manifest's settings and triggers, and its agents and
   * scenarios.
   */
  function pluginCard(l: LibraryView, c: ConfigData) {
    const agents = c.ok ? new Map(c.agents.map((a) => [a.name, a])) : new Map<string, AgentView>();
    const custom = c.ok ? c.config.custom : {};
    const status = !l.exists ? `${icon('alert')}Not found at ${esc(l.file)}` : l.error ? `${icon('alert')}${esc(l.error)}` : !l.enabled ? 'Off: listed, and none of its agents or scenarios load.' : '';
    const agentRows = l.agents.map((n) => {
      const a = agents.get(n);
      return `<li><a data-action="nav" data-name="agents" class="mono">${esc(n)}</a>${a ? `<span class="chip small">${esc(OUTPUT_INFO[a.output]?.label ?? a.output)}</span><span class="muted small">${esc(a.description)}</span>` : ''}</li>`;
    });
    const scenarioRows = l.scenarios.map((id) => {
      const sc = custom[id];
      return `<li>${sc && l.enabled ? `<a data-action="sc-view-diagram" data-id="${esc(id)}">${esc(sc.label)}</a>` : `<span class="mono">${esc(id)}</span>`}${sc && sc.description ? `<span class="muted small">${esc(sc.description)}</span>` : ''}</li>`;
    });
    const open = pluginOpen(l.file);
    const healthy = l.exists && !l.error;
    const missing = l.plugin && l.plugin.missing.length;
    const description = (l.plugin && l.plugin.description) || '';
    const holds = healthy ? `${plural(l.agents.length, 'agent')} · ${plural(l.scenarios.length, 'scenario')}` : '';
    const problem = !l.exists ? 'not found' : l.error ? 'does not load' : missing ? 'needs a newer Claudestrator' : '';
    return `<li class="plugin-tile ${l.enabled ? '' : 'off'} ${open ? 'open' : ''}" data-file="${esc(l.file)}">
      <div class="plugin-head">
        <label class="switch" title="${l.enabled ? 'On: its agents and scenarios load' : 'Off: it stays listed and does not load'}"><input type="checkbox" data-change="plugin-enabled" data-file="${esc(l.file)}" data-kind="${l.scope}" aria-label="${esc(l.label)} on" ${l.enabled ? 'checked' : ''}><span class="track"></span></label>
        <button class="plugin-fold" data-action="plugin-fold" data-file="${esc(l.file)}" aria-expanded="${open}" title="${open ? 'Fold' : 'Show its agents, scenarios and settings'}">${icon('chevron', 'chev')}<span class="plugin-name">${esc(l.label)}</span>${l.plugin && l.plugin.version ? `<span class="chip small mono" title="Its plugin ${esc(l.plugin.name)}, this version">${esc(l.plugin.version)}</span>` : ''}</button>
        <button class="btn ghost sm" data-action="lib-open" data-file="${esc(l.file)}" title="Open ${esc(l.file)}" aria-label="Open its library file" ${l.exists ? '' : 'disabled'}>${icon('edit')}</button>
        <button class="btn ghost sm danger" data-action="lib-remove" data-file="${esc(l.file)}" data-kind="${l.scope}" title="Remove from the list" aria-label="Remove ${esc(l.label)}">${icon('trash')}</button>
      </div>
      ${description ? `<p class="muted small plugin-desc" title="${esc(description)}">${esc(description)}</p>` : ''}
      <div class="plugin-meta">${holds ? `<span class="muted small">${holds}</span>` : ''}${problem ? `<span class="chip small warn">${icon('alert')}${problem}</span>` : ''}${l.enabled ? '' : '<span class="chip small">off</span>'}<span class="grow"></span><span class="chip small" title="${l.scope === 'user' ? 'Listed in ~/.claudestrator/config.yaml' : "Listed in this project's .claudestrator/config.yaml: teammates get it too"}">${l.scope === 'user' ? 'all my projects' : 'this project'}</span></div>
      ${l.plugin ? `<div data-region="${runsRegion(l.plugin.name)}"></div>` : ''}
      ${open ? `<div class="plugin-more">
        <p class="muted small mono plugin-entry" title="Listed as ${esc(l.entry)}">${esc(l.file)}</p>
        ${status ? `<p class="muted small plugin-status">${status}</p>` : ''}
        ${healthy ? pluginReview(l, c) : ''}
        ${healthy ? pluginManifest(l) : ''}
        ${healthy ? `<div class="plugin-holds">
          <div><h4 class="sc-list-head">${plural(l.agents.length, 'agent')}</h4>${agentRows.length ? `<ul class="plugin-list">${agentRows.join('')}</ul>` : '<p class="muted small">None.</p>'}</div>
          <div><h4 class="sc-list-head">${plural(l.scenarios.length, 'scenario')}</h4>${scenarioRows.length ? `<ul class="plugin-list">${scenarioRows.join('')}</ul>` : '<p class="muted small">None.</p>'}</div>
        </div>` : ''}
      </div>` : ''}
    </li>`;
  }

  /** One group of tiles: the scenario libraries, or the plugins with a manifest. */
  function pluginGroup({ title, hint, libs, c }: { title: string; hint: string; libs: LibraryView[]; c: ConfigData }): string {
    if (!libs.length) return '';
    return `<section class="plugin-group">
      <div class="plugin-group-head"><h2>${title}</h2><span class="muted small">${hint}</span></div>
      <ul class="plugin-tiles">${libs.map((l) => pluginCard(l, c)).join('')}</ul>
    </section>`;
  }

  /** How much of a watched log the page keeps: its end. */
  const LOG_KEEP = 200 * 1024;
  const RUN_STATE: Record<PluginRunView['state'], { label: string; tip: string }> = {
    running: { label: 'running', tip: 'Its process runs' },
    stopped: { label: 'stopped', tip: 'Stopped by a signal (Stop, Ctrl-C or kill): it cleaned up after itself' },
    ended: { label: 'ended', tip: 'Its process is gone without saying it stopped: it may have crashed' },
  };

  /** A run as one row of its plugin's running reviews: where, what, how far, and what can be done to it. */
  function runRow(r: PluginRunView, watched: boolean): string {
    const live = r.state === 'running';
    const stateChip = `<span class="chip small ${r.state === 'ended' ? 'warn' : ''}" title="${RUN_STATE[r.state].tip}">${live ? '<span class="spinner xs"></span>' : ''}${RUN_STATE[r.state].label}</span>`;
    return `<li class="plugin-run ${watched ? 'watched' : ''}" data-id="${esc(r.id)}">
      <div class="plugin-run-head">
        ${stateChip}<span class="chip small mono plugin-run-plugin">${esc(r.plugin)}</span>
        <a class="mono" data-action="open-url" data-url="${esc(r.url)}" title="${esc(r.url)}">${esc(r.repo)}#${r.pr}</a>
        <span class="plugin-run-title" title="${esc(r.title)}">${esc(r.title)}</span>
        <span class="muted small">${esc(r.scenario)}${r.round !== null ? ` · round ${r.round}` : ''} · started ${ago(r.startedAt)}</span>
        <span class="grow"></span>
        ${r.log || watched ? `<button class="btn ghost sm" data-action="run-watch" data-id="${esc(r.id)}" aria-pressed="${watched}">${icon('eye')}${watched ? 'Hide log' : 'Log'}</button>` : '<span class="muted small">in a terminal</span>'}
        ${live
          ? `<button class="btn ghost sm" data-action="run-stop" data-id="${esc(r.id)}" title="Stops it as Ctrl-C would: the agents stop and it cleans up">${icon('stop')}Stop</button>`
          : `<button class="btn ghost sm" data-action="run-again" data-id="${esc(r.id)}" title="Runs it again with --force, from ${esc(r.repoRoot)}">${icon('refresh')}Run again</button><button class="btn ghost sm" data-action="run-dismiss" data-id="${esc(r.id)}" title="Takes it off this list">${icon('x')}</button>`}
      </div>
      ${r.last ? `<p class="muted small mono plugin-run-last" title="${esc(r.last)}">${esc(r.last)}</p>` : ''}
    </li>`;
  }

  views.plugins = {
    c: null,
    reviews: {},
    runs: null,
    watching: null,
    timer: null,
    entered: 0,
    reading: Promise.resolve(),
    async enter() {
      const entered = ++this.entered;
      $('#view')!.innerHTML = `<div class="page plugins-page" data-region="plugins"></div>`;
      this.runs = null;
      await this.load();
      if (entered !== this.entered || !window.CS.phoneMay('pluginRuns')) return;
      // Read again two seconds after the last read ended, not every two seconds: a slow one is never overtaken.
      const tick = async (): Promise<void> => {
        this.timer = null;
        await this.loadRuns();
        if (entered === this.entered) this.timer = setTimeout(() => void tick(), 2000);
      };
      await tick();
    },
    leave() {
      this.entered++;
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
    },
    loadRuns() {
      const read = this.reading.then(() => this.readRuns());
      this.reading = read.catch(() => undefined);
      return read;
    },
    async readRuns() {
      const runs = await call('pluginRuns').catch(() => null);
      if (runs) this.runs = runs;
      const w = this.watching;
      if (w && this.runs?.some((r) => r.id === w.id)) {
        const part = await call('pluginRunLog', { id: w.id, from: w.next }).catch(() => null);
        // Another run was watched meanwhile.
        if (part && this.watching === w) {
          const text = (part.reset ? '' : w.text) + part.text;
          w.text = text.length > LOG_KEEP ? text.slice(text.length - LOG_KEEP) : text;
          w.next = part.next;
        }
      } else if (w) this.watching = null;
      this.renderRuns();
    },
    renderRuns() {
      const runs = this.runs;
      if (!runs) return;
      const w = this.watching;
      const list = (rs: PluginRunView[]): string => `<ul class="plugin-runs">${rs.map((r) => runRow(r, w !== null && w.id === r.id)).join('')}</ul>${w && rs.some((r) => r.id === w.id) ? '<pre class="log plugin-run-log" data-region="plugin-run-log"></pre>' : ''}`;
      const tools = (this.c?.libraries ?? []).flatMap((l) => (l.plugin ? [{ l, name: l.plugin.name }] : []));
      for (const { l, name } of tools) {
        const own = runs.filter((r) => r.plugin === name);
        const body = own.length
          ? `<div class="plugin-tile-runs"><h4 class="sc-list-head">${icon('activity')}Running reviews</h4>${list(own)}</div>`
          : pluginOpen(l.file)
            ? `<p class="muted small plugin-tile-runs">${icon('activity')}No review of its own runs now. One it starts by itself, on this machine and in any repository, shows here while it runs, with its log.</p>`
            : '';
        patch(runsRegion(name), body);
      }
      // A review of a plugin this project does not list has no tile to go in.
      const named = new Set(tools.map((t) => t.name));
      const others = runs.filter((r) => !named.has(r.plugin));
      patch('plugin-runs', others.length ? `<section class="card plugin-runs-card">
        <div class="plugin-runs-head"><h2>${icon('activity')}Other running reviews</h2><span class="muted small">Reviews plugins not listed here run by themselves on this machine: their logs, live. A review Claudestrator runs is a task.</span></div>
        ${list(others)}
      </section>` : '');
      const pre = $('[data-region="plugin-run-log"]');
      if (!pre || !w) return;
      // Kept at its end while you are there; left where you scrolled to otherwise.
      const atEnd = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 24;
      if (pre.textContent !== w.text) pre.textContent = w.text || 'Nothing in its log yet.';
      if (atEnd) pre.scrollTop = pre.scrollHeight;
    },
    async load() {
      this.c = await call('config');
      this.render();
    },
    onConfig() {
      void this.load();
    },
    refresh() {
      return Promise.all([window.CS.loadOverview(), this.load()]);
    },
    render() {
      const c = this.c;
      if (!c) return;
      if (!c.root) return void patch('plugins', `<div class="empty-state">${icon('folder', 'big')}<h2>Open a folder first</h2></div>`);
      const libs = c.libraries;
      patch(
        'plugins',
        `<div class="page-head">
          <div><h1>${icon('puzzle')}Plugins</h1>
          <p class="lead">Agents and scenarios kept in a folder of their own (<code>library.yaml</code>, with their instructions beside it), for all your projects or for this one. They load before your config, so this project can change their agents without touching the plugin. Turn one off to keep it listed without loading it.</p></div>
          <div class="row"><button class="btn primary" data-action="lib-add">${icon('plus')}Add plugin…</button></div>
        </div>
        ${c.ok ? '' : errorsHtml(c.errors)}
        ${libs.length
          ? `${pluginGroup({ title: 'Scenarios', hint: 'Agents and scenarios you start as tasks.', libs: libs.filter((l) => !l.plugin), c })}${pluginGroup({ title: 'Tools', hint: 'Plugins with a manifest: settings, what starts them, and the reviews they run by themselves on this machine.', libs: libs.filter((l) => l.plugin), c })}`
          : `<div class="empty-state">${icon('puzzle', 'big')}<h2>No plugins yet</h2><p class="muted">Add a folder with a <code>library.yaml</code>, or an empty folder to start one. Agents and scenarios of this project move into a plugin from the Agents and Scenarios pages.</p></div>`}
        <div data-region="plugin-runs"></div>`
      );
      this.renderRuns();
    },
    actions: {
      'run-watch': (el) => {
        const id = el.dataset.id ?? '';
        views.plugins.watching = views.plugins.watching?.id === id ? null : { id, text: '', next: null };
        void views.plugins.loadRuns();
      },
      'run-stop': async (el) => {
        if (await save({ method: 'stopPluginRun', params: { id: el.dataset.id ?? '' }, ok: 'Stopping' })) await views.plugins.loadRuns();
      },
      'run-again': async (el) => {
        const id = el.dataset.id ?? '';
        if (!(await save({ method: 'runPluginRunAgain', params: { id }, ok: 'Started again' }))) return;
        views.plugins.watching = { id, text: '', next: null };
        await views.plugins.loadRuns();
      },
      'run-dismiss': async (el) => {
        if (await save({ method: 'dismissPluginRun', params: { id: el.dataset.id ?? '' }, ok: 'Dismissed' })) await views.plugins.loadRuns();
      },
      'plugin-setting-reset': async (el) => {
        if (await save({ method: 'resetPluginSetting', params: { file: el.dataset.file ?? '', path: el.dataset.path ?? '' }, ok: "The plugin's own value again" })) await views.plugins.load();
      },
      // A task for each link; the links that started nothing stay in the field, to mend and start again.
      'plugin-review': async (el) => {
        const l = views.plugins.c?.libraries.find((x) => x.file === el.dataset.file);
        if (!l || !views.plugins.c) return;
        const f = reviewForm(l.file);
        const { picked } = reviewScenarios(l, views.plugins.c);
        if (!picked || f.busy) return;
        if (!f.text.trim()) return toast('Paste the link of a pull request', 'warn');
        f.busy = true;
        f.results = [];
        views.plugins.render();
        const results = await attempt('startReviews', { text: f.text, scenario: picked, once: f.once });
        f.busy = false;
        if (results) {
          f.results = results;
          f.text = results.filter((r) => !r.started).map((r) => r.link).join('\n');
          await window.CS.loadOverview();
        }
        views.plugins.render();
      },
      'plugin-fold': (el) => {
        const file = el.dataset.file ?? '';
        S.ui.pluginsOpen = { ...S.ui.pluginsOpen, [file]: !pluginOpen(file) };
        persist();
        views.plugins.render();
      },
    },
    inputs: {
      'plugin-links': (el) => {
        reviewForm(el.dataset.file ?? '').text = el.value;
      },
    },
    changes: {
      'plugin-review-scenario': (el) => {
        reviewForm(el.dataset.file ?? '').scenario = el.value;
      },
      'plugin-review-once': (el) => {
        reviewForm(el.dataset.file ?? '').once = el.checked;
      },
      // A value of a plugin's form, as its type reads it: severities are the ticked boxes of its row.
      'plugin-setting': async (el) => {
        const input = el as HTMLInputElement;
        const type = el.dataset.kind;
        // An emptied number is no 0: it goes back to what it was (Reset takes yours away).
        if (type === 'number' && !input.value.trim()) {
          input.value = input.defaultValue;
          return;
        }
        const value =
          type === 'boolean' ? input.checked
          : type === 'number' ? Number(input.value)
          : type === 'severities' ? Array.from(el.closest('.plugin-sevs')?.querySelectorAll<HTMLInputElement>('input') ?? []).filter((x) => x.checked).map((x) => x.value)
          : input.value;
        if (await save({ method: 'setPluginSetting', params: { file: el.dataset.file ?? '', path: el.dataset.path ?? '', value }, ok: 'Saved' })) await views.plugins.load();
        else views.plugins.render();
      },
      'plugin-enabled': async (el) => {
        const scope = el.dataset.kind === 'user' ? 'user' : 'project';
        const label = el.closest('.plugin-tile')?.querySelector('.plugin-name')?.textContent ?? 'The plugin';
        if (await save({ method: 'setLibraryEnabled', params: { file: el.dataset.file ?? '', scope, enabled: el.checked }, ok: `${label} ${el.checked ? 'on' : 'off'}` })) {
          await window.CS.loadOverview();
          await views.plugins.load();
        } else el.checked = !el.checked;
      },
    },
  };

  // ---------- agents ----------

  views.agents = {
    c: null,
    open: {},
    newOpen: false,
    async enter() {
      $('#view')!.innerHTML = `<div class="page agents-page" data-region="agents"></div>`;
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
        patch('agents', `<h1>${icon('users')}Agents & pipeline</h1>${errorsHtml(c.errors)}`);
        return;
      }
      const byName = Object.fromEntries(c.agents.map((a) => [a.name, a]));
      const colors = Object.fromEntries(c.agents.map((a) => [a.name, a.color]));
      const known = (names: readonly string[]) =>
        names.flatMap((n) => {
          const a = byName[n];
          return a ? [a] : [];
        });
      const inPipeline = known(c.config.pipeline);
      const pipelineNames = new Set(inPipeline.map((a) => a.name));
      const scenarios = c.config.scenarios || {};
      const removed = c.config.removedScenarios || [];
      // Agents of the report scenarios have their own sections; everything else outside the pipeline is listed once,
      // including the agents your own and your libraries' scenarios run.
      const inReports = new Set(Object.values(scenarios).flat());
      const others = c.agents.filter((a) => !pipelineNames.has(a.name) && !inReports.has(a.name));
      const open = this.open;
      const defaults = c.defaults;
      patch(
        'agents',
        `<div class="page-head">
          <div><h1>${icon('users')}Agents</h1>
          <p class="lead">Every agent this project can run: its model, effort and instructions. What it <b>produces</b> decides how a task uses it: a <b>plan</b> waits for your approval, <b>code</b> runs per repo, <b>tests</b> across them, a <b>review</b> sends blocking findings back for a fix round. <a data-action="nav" data-name="scenarios">Scenarios</a> decide where each one runs.</p></div>
          <div class="row"><button class="btn ghost" data-action="open-config">${icon('edit')}config.yaml</button><button class="btn" data-action="backup-save" title="Save agents, pipeline and scenarios to a file">${icon('download')}Save backup</button><button class="btn" data-action="backup-restore" title="Bring agents, pipeline and scenarios back from a backup file">${icon('upload')}Restore</button><button class="btn primary" data-action="agent-new-open">${icon('plus')}New agent</button></div>
        </div>
        <div class="card flow-card"><div class="flow-label muted small">A task goes through</div>${outlineHtml(c.outline, colors)}</div>
        ${warningsHtml(c.warnings)}
        ${this.newOpen ? newAgentForm(c) : ''}
        <h3 class="section-title">In Deliver <span class="muted small">· in this order; drag to reorder</span></h3>
        <div class="agent-list" data-dropzone="pipeline">
          ${inPipeline.map((a, i) => agentCard(a, { index: i, total: inPipeline.length, open: Boolean(open[a.name]), defaults, libraries: c.libraries })).join('')}
        </div>
        <h3 class="section-title">Other scenarios</h3>
        <p class="muted small">Read-only agents that end with a report instead of PRs. Pick the scenario in the task composer, or let your words pick it (“перевір готовність…”, “аудит…”).</p>
        ${REPORT_SCENARIOS.filter((sc) => !removed.includes(sc)).map((sc) => {
          const agents = known(scenarios[sc] || []);
          return `<div class="scenario-block"><div class="sb-head">${icon(SCENARIO_INFO[sc]!.icon)}<b>${esc(SCENARIO_INFO[sc]!.label)}</b><span class="muted small">${esc(SCENARIO_INFO[sc]!.hint)}</span></div>
            <div class="agent-list">${agents.length ? agents.map((a) => agentCard(a, { index: -1, total: 0, open: Boolean(open[a.name]), scenario: sc, defaults, libraries: c.libraries })).join('') : `<div class="muted small">No agent: add one that produces a ${esc(OUTPUT_INFO[sc]!.label)} report.</div>`}</div></div>`;
        }).join('')}
        ${others.length ? `<h3 class="section-title">Not in a pipeline</h3><p class="muted small">Agents that <a data-action="nav" data-name="scenarios">your scenarios</a> run, and agents not used yet.</p><div class="agent-list">${others.map((a) => agentCard(a, { index: -1, total: 0, open: Boolean(open[a.name]), defaults, libraries: c.libraries })).join('')}</div>` : ''}
        <p class="muted small">Plugins, folders of agents and scenarios of their own, are added, turned off and removed on the <a data-action="nav" data-name="plugins">Plugins</a> page.</p>
        <p class="muted small">Changes are saved to <code>.claudestrator/config.yaml</code> and apply to new tasks; a running task keeps the pipeline it started with, but picks up edited instructions for its next agent.</p>`
      );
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
      'agent-toggle-open': (el) => {
        const v = views.agents;
        v.open = { ...v.open, [el.dataset.name]: !v.open[el.dataset.name] };
        v.render();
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
      'agent-runs': async (el) => {
        const runs = el.value || null;
        if (await save({ method: 'updateAgent', params: { name: el.dataset.name, patch: { runs } }, ok: `${el.dataset.name}: ${el.selectedOptions[0]?.textContent}` })) views.agents.load();
      },
      'agent-effort': async (el) => {
        const effort = el.value || null;
        if (await save({ method: 'updateAgent', params: { name: el.dataset.name, patch: { effort } }, ok: `${el.dataset.name}: ${effort ? `effort ${effort}` : 'default effort'}` })) views.agents.load();
      },
      'agent-mcp': async (el) => {
        if (await save({ method: 'updateAgent', params: { name: el.dataset.name, patch: { mcp: el.checked } }, ok: `${el.dataset.name}: ${el.checked ? 'MCP servers on' : 'no MCP servers'}` })) views.agents.load();
      },
      'agent-color': async (el) => {
        if (await save({ method: 'updateAgent', params: { name: el.dataset.name, patch: { color: el.value } }, ok: null })) views.agents.load();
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
  const dragCard = (e: Event) => (e.target instanceof Element ? e.target.closest<HTMLElement>('.agent-card[draggable="true"]') : null);
  document.addEventListener('dragstart', (e) => {
    const card = dragCard(e);
    if (!card) return;
    dragName = card.dataset.name ?? null;
    card.classList.add('dragging');
    e.dataTransfer!.effectAllowed = 'move';
  });
  document.addEventListener('dragend', () => {
    dragName = null;
    $$('.agent-card').forEach((c) => c.classList.remove('dragging', 'drop-before', 'drop-after'));
  });
  document.addEventListener('dragover', (e) => {
    const card = dragCard(e);
    if (!card || !dragName) return;
    e.preventDefault();
    const r = card.getBoundingClientRect();
    const before = e.clientY < r.top + r.height / 2;
    $$('.agent-card').forEach((c) => c.classList.remove('drop-before', 'drop-after'));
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

  interface AgentCardOptions {
    index: number;
    total: number;
    open: boolean;
    /** The report scenario the card is listed under, if any. */
    scenario?: string;
    defaults: DefaultsView | null;
    libraries: LibraryView[];
  }

  /** The library whose definition counts (the last one listed among the layers), by its name; none for the project's own. */
  const libraryOf = (layers: string[] | undefined): string | undefined => (layers || []).filter((l) => l.startsWith('library:')).map((l) => l.slice('library:'.length)).pop();

  function libraryChip(lib: string | undefined, changedHere: boolean) {
    if (!lib) return '';
    return `<span class="chip small lib-chip" title="${esc(`From the plugin ${lib}${changedHere ? '; changed in this project' : ''}`)}">${icon('folder')}${esc(lib)}${changedHere ? ' ·  changed here' : ''}</span>`;
  }

  function agentCard(a: AgentView, { index, total, open, scenario, defaults, libraries }: AgentCardOptions) {
    const inPipeline = index >= 0;
    const info = OUTPUT_INFO[a.output] || { label: a.output, hint: '' };
    const reportAgent = REPORT_SCENARIOS.includes(a.output);
    const choices = modelChoices(defaults);
    const known = choices.some(([m]) => m === a.model);
    const extra: [string, string][] = known ? [] : [[a.model, a.model]];
    const models = [...choices, ...extra].map(([m, label]) => `<option value="${esc(m)}" ${m === a.model ? 'selected' : ''}>${esc(label)}</option>`).join('');
    const act = a.actual;
    const supported = defaults ? (defaults.models.find((m) => m.model === act.model || m.value === a.model)?.efforts ?? []) : null;
    const lineage = a.lineage ?? [];
    return `<article class="agent-card ${agentColor(a.color)} ${a.enabled ? '' : 'disabled'} ${open ? 'open' : ''}" data-name="${esc(a.name)}" draggable="${inPipeline}">
      <div class="ac-top">
        ${inPipeline ? `<span class="grip" title="Drag to reorder">${icon('grip')}</span><span class="ac-index">${index + 1}</span>` : ''}
        <span class="adot big"></span>
        <div class="ac-title">
          <div class="ac-name">${esc(a.name)}<span class="out-badge out-${a.output}" title="${esc(info.hint)}">${esc(info.label)}</span>${libraryChip(libraryOf(a.layers), (a.layers || []).includes('project'))}${lineage.length > 1 ? `<span class="muted small">extends ${esc(lineage[lineage.length - 2])}</span>` : ''}${a.overridden ? '<span class="chip small" title="This workspace changes this agent">customized</span>' : ''}</div>
          <div class="ac-desc muted">${esc(a.description)}</div>
        </div>
        <label class="switch" title="${a.enabled ? 'On: runs in every new task' : 'Off: skipped'}"><input type="checkbox" data-change="agent-enabled" data-name="${esc(a.name)}" ${a.enabled ? 'checked' : ''}><span class="track"></span></label>
      </div>
      <div class="ac-controls">
        <label class="mini-field" title="Model">${icon('zap')}<select class="input sm" data-change="agent-model" data-name="${esc(a.name)}" aria-label="Model">${models}<option value="__custom">Other model id…</option></select><input class="input sm custom-model" hidden placeholder="claude-…" data-change="agent-model-custom" data-name="${esc(a.name)}"></label>
        <label class="mini-field effort-field eff-${act.effort || 'none'} ${a.effort ? '' : 'is-default'}" title="${esc(`Reasoning effort (claude --effort). Runs at ${act.effort || 'the model default'}${a.effort ? '' : ', the default for this model and account'}.`)}">${icon('gauge')}<select class="input sm" data-change="agent-effort" data-name="${esc(a.name)}" aria-label="Effort">${effortOptions({ current: a.effort, actual: act, supported })}</select></label>
        ${a.output === 'code' || a.output === 'tests' ? runsField(a) : ''}
        <button class="btn sm" data-action="agent-instructions" data-name="${esc(a.name)}">${icon('edit')}Instructions</button>
      </div>
      <div class="ac-foot">
        <button class="btn ghost sm" data-action="agent-toggle-open" data-name="${esc(a.name)}">${icon('gear')}${open ? 'Less' : 'More'}</button>
        <span class="grow"></span>
        ${inPipeline ? `<button class="icon-btn" data-action="agent-up" data-name="${esc(a.name)}" ${index === 0 ? 'disabled' : ''} title="Move up">${icon('up')}</button><button class="icon-btn" data-action="agent-down" data-name="${esc(a.name)}" ${index === total - 1 ? 'disabled' : ''} title="Move down">${icon('down')}</button>` : scenario ? '' : reportAgent ? `<button class="btn sm" data-action="agent-add-scenario" data-scenario="${a.output}" data-name="${esc(a.name)}">${icon('plus')}Add to ${esc(SCENARIO_INFO[a.output]!.label)}</button>` : `<button class="btn sm" data-action="agent-add" data-name="${esc(a.name)}">${icon('plus')}Add to pipeline</button>`}
      </div>
      ${open ? `<div class="ac-more">
        <label class="field"><span>Description <span class="muted">(what the agent is for)</span></span><input class="input" data-change="agent-field" data-field="description" data-name="${esc(a.name)}" value="${esc(a.description)}"></label>
        <div class="field-row two">
          <label class="field"><span>Tools <span class="muted">(empty = all)</span></span><input class="input mono" data-change="agent-field" data-field="tools" data-name="${esc(a.name)}" value="${esc((a.tools || []).join(', '))}" placeholder="Read, Edit, Write, Grep, Glob, Bash"></label>
          <label class="field"><span>Never allowed</span><input class="input mono" data-change="agent-field" data-field="disallowedTools" data-name="${esc(a.name)}" value="${esc((a.disallowedTools || []).join(', '))}" placeholder="WebFetch"></label>
        </div>
        <label class="check-line" title="Every MCP server adds its tool list to each turn. Off: this agent sees none."><input type="checkbox" data-change="agent-mcp" data-name="${esc(a.name)}" ${a.mcp === false ? '' : 'checked'}><span>MCP servers (Jira, Grafana, docs…) <span class="muted">turn off for agents that only work on the repo</span></span></label>
        ${a.mcp === false ? '' : `<label class="field"><span>Only these MCP servers <span class="muted">(names as Integrations lists them, comma separated; empty = every one)</span></span><input class="input mono" data-change="agent-field" data-field="mcpServers" data-name="${esc(a.name)}" value="${esc((a.mcpServers || []).join(', '))}" placeholder="Atlassian, Grafana"></label>`}
        <div class="field-row two">
          <label class="field"><span>Color</span><select class="input" data-change="agent-color" data-name="${esc(a.name)}">${['red', 'blue', 'green', 'yellow', 'purple', 'orange', 'pink', 'cyan'].map((c) => `<option ${c === a.color ? 'selected' : ''}>${c}</option>`).join('')}</select></label>
          <div class="field"><span>Instructions come from</span><div class="sources">${a.instructionSources.map((s) => `<div class="mono small"><span class="chip small">${esc(s.mode)}</span> ${esc(s.source)}</div>`).join('') || '<span class="muted">nowhere</span>'}</div></div>
        </div>
        <details class="preview"><summary>Preview the instructions (${a.instructionsLength} chars)</summary><pre class="code-pre">${esc(a.instructionsPreview)}${a.instructionsLength > a.instructionsPreview.length ? '\n…' : ''}</pre></details>
        <div class="row">
          ${a.overridden ? `<button class="btn ghost sm" data-action="agent-reset" data-name="${esc(a.name)}">${icon('refresh')}Reset to default</button>` : ''}
          ${inPipeline ? `<button class="btn ghost sm danger" data-action="agent-remove" data-name="${esc(a.name)}">${icon('x')}Remove from pipeline</button>` : ''}
          ${scenario ? `<button class="btn ghost sm danger" data-action="agent-remove-scenario" data-scenario="${scenario}" data-name="${esc(a.name)}">${icon('x')}Remove from ${esc(SCENARIO_INFO[scenario]!.label)}</button>` : ''}
          ${(a.layers || []).includes('project') ? libraryMove('agent', a.name, libraries) : ''}
        </div>
      </div>` : ''}
    </article>`;
  }

  /** Per repo or once across all repos, for code and tests agents; the output's default is no setting. */
  function runsField(a: AgentView) {
    const def = a.output === 'code' ? 'per-repo' : 'all-repos';
    const label = { 'per-repo': 'Once per repo', 'all-repos': 'Once across all repos' };
    const opt = (v: keyof typeof label) => `<option value="${v === def ? '' : v}" ${(a.runs || def) === v ? 'selected' : ''}>${label[v]}${v === def ? ' (default)' : ''}</option>`;
    return `<label class="mini-field" title="Where it runs: once in each repo of the plan, one after another, or once with every repo of the plan in one session (it sees all the changes and the contracts between them)">${icon('repo')}<select class="input sm" data-change="agent-runs" data-name="${esc(a.name)}" aria-label="Runs">${opt('per-repo')}${opt('all-repos')}</select></label>`;
  }

  function newAgentForm(c: ConfigOk) {
    return `<section class="card new-agent">
      <h3>${icon('plus')}New agent</h3>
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
      <div class="row end"><button class="btn ghost" data-action="agent-new-open">Cancel</button><button class="btn primary" data-action="agent-create">${icon('check')}Create & write instructions</button></div>
    </section>`;
  }

  // ---------- repos ----------

  const isRepoField = (f: string): f is 'name' | 'path' | 'role' | 'baseBranch' => f === 'name' || f === 'path' || f === 'role' || f === 'baseBranch';
  const isGateField = (f: string): f is 'name' | 'cmd' | 'when' | 'dir' => f === 'name' || f === 'cmd' || f === 'when' || f === 'dir';

  views.repos = {
    r: null,
    drafts: {},
    results: {},
    picked: null,
    open: {},
    async enter() {
      $('#view')!.innerHTML = `<div class="page repos-page" data-region="repos"></div>`;
      this.drafts = {};
      this.results = {};
      this.open = {};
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
      const draft = { name: repo.name, path: repo.path, role: repo.role || '', baseBranch: repo.baseBranch, gates: repo.gates.map((g) => ({ ...g })) };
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
      patch(
        'repos',
        `<div class="page-head"><div><h1>${icon('repo')}Repos & checks</h1>
          <p class="lead">The repositories agents may change, and the checks (gates) that must pass after an agent touches one. A red check goes back to the agent with its output, up to the attempt limit in Settings.</p></div>
          <div class="row"><button class="btn" data-action="open-config">${icon('edit')}config.yaml</button><button class="btn" data-action="nav" data-name="sync" title="Pull the default branch into the repos you pick, then delete the branches it already holds">${icon('refresh')}Sync repos…</button><button class="btn primary" data-action="repo-pick">${icon('folder')}Add repository…</button></div></div>
        ${this.picked ? pickedCard(this.picked) : ''}
        ${r.repos.length ? `<section class="card repo-table"><div class="rt-row rt-head" aria-hidden="true"><span>Repository</span><span>Checkout</span><span>Base</span><span>Checks</span><span></span></div>${r.repos.map((x) => this.repoRow(x)).join('')}</section>` : this.picked ? '' : `<div class="banner info">${icon('info')}<div class="grow">No repos configured yet. Without them, agents work in folders named by the plan, with no checks.</div><div class="banner-actions"><button class="btn sm primary" data-action="repo-pick">${icon('folder')}Add repository…</button></div></div>`}
        ${r.detected.length ? `<section class="card detected"><h3>${icon('search')}Found in this workspace</h3>${r.detected.map((d, i) => `<label class="det-row"><input type="checkbox" class="det-check" data-i="${i}" checked><b>${esc(d.name)}</b><span class="muted mono small">${esc(d.path)}</span>${d.stack.map((s) => `<span class="chip small">${esc(s)}</span>`).join('')}<span class="muted small">${d.gates.length ? d.gates.map((g) => esc(g.name)).join(', ') : 'no checks found'}</span></label>`).join('')}<div class="row end"><button class="btn primary sm" data-action="repo-add-detected">${icon('plus')}Add selected</button></div></section>` : ''}
        <section class="card context-card"><h3>${icon('doc')}What every agent reads first</h3>
          <p class="muted small">A short workspace map (what each repo is, the contracts between them, the merge order) is the cheapest way to better plans.</p>
          ${r.context.length ? r.context.map((f) => `<div class="ctx-row">${icon(f.exists ? 'doc' : 'alert')}<a class="path" data-action="ctx-open" data-path="${esc(f.file)}">${esc(f.rel)}</a>${f.exists ? '' : '<span class="badge tone-error">missing</span>'}<span class="grow"></span><button class="icon-btn" data-action="ctx-remove" data-file="${esc(f.file)}" title="Stop giving this to agents">${icon('x')}</button></div>`).join('') : '<div class="muted small">Nothing yet.</div>'}
          <div class="row">${r.context.some((f) => /workspace\.md$/.test(f.file)) ? '' : `<button class="btn sm" data-action="ctx-map">${icon('wand')}Create workspace map</button>`}<button class="btn ghost sm" data-action="ctx-add">${icon('plus')}Add a file…</button></div>
        </section>`
      );
    },
    /** A repo in the table: where it is, its checkout, its base, its checks and their last run; Edit opens its form under it. */
    repoRow(x) {
      const st = x.status;
      const res = this.results[x.name];
      const open = Boolean(this.open[x.name] || this.drafts[x.name]);
      const state = !st?.exists ? '<span class="badge tone-error">folder missing</span>' : !st.isRepo ? '<span class="badge tone-error">not a git repo</span>' : `<span class="chip">${icon('branch')}${esc(st.branch || '?')}</span>${st.dirty ? `<span class="badge tone-warn">${plural(st.dirty, 'change')}</span>` : '<span class="badge tone-ok">clean</span>'}`;
      const checks = x.gates.length
        ? x.gates.map((g) => {
            const r = res && res.results.find((y) => y.gate === g.name);
            return `<span class="gate-chip ${r ? (r.status === 'pass' ? 'on' : r.status === 'fail' ? 'bad' : '') : ''}" title="${esc(g.cmd)}">${r ? icon(r.status === 'pass' ? 'check' : r.status === 'fail' ? 'x' : 'chevron') : ''}${esc(g.name)}</span>`;
          }).join('')
        : '<span class="muted small">no checks</span>';
      return `<div class="rt-item ${open ? 'open' : ''}">
        <div class="rt-row">
          <div class="rt-repo"><b>${esc(x.name)}</b><span class="muted mono small">${esc(x.path)}</span>${x.role ? `<span class="muted small">${esc(x.role)}</span>` : ''}</div>
          <div class="rt-state">${state}</div>
          <div class="rt-base mono small"><span class="rt-label">base </span>${esc(x.baseBranch)}</div>
          <div class="rt-checks">${checks}</div>
          <div class="rt-actions">
            <button class="btn ghost sm" data-action="repo-run" data-repo="${esc(x.name)}" ${x.gates.length && !this.drafts[x.name] ? '' : 'disabled'}>${icon('beaker')}Run checks</button>
            <button class="btn ghost sm" data-action="repo-toggle" data-repo="${esc(x.name)}" aria-expanded="${open}">${icon('edit')}${open ? 'Close' : 'Edit'}</button>
          </div>
        </div>
        ${open ? this.repoCard(x) : res && res.status !== 'pass' ? `<div class="rt-results">${gateResults(res)}</div>` : ''}
      </div>`;
    },
    repoCard(x) {
      const d = this.drafts[x.name];
      const v = d || x;
      const st = x.status;
      const dirty = Boolean(d);
      const res = this.results[x.name];
      const suggested = x.suggested.filter((g) => !v.gates.some((h) => h.name === g.name || h.cmd === g.cmd));
      return `<article class="card repo-card ${dirty ? 'editing' : ''}">
        <div class="rc-head">
          <div class="rc-title">${icon('repo')}<input class="input inline lg" data-input="repo-field" data-repo="${esc(x.name)}" data-field="name" data-key="rn-${esc(x.name)}" value="${esc(v.name)}" spellcheck="false" aria-label="Repo name"></div>
          <div class="rc-status">${!st?.exists ? '<span class="badge tone-error">folder missing</span>' : !st.isRepo ? '<span class="badge tone-error">not a git repo</span>' : `<span class="chip">${icon('branch')}${esc(st.branch || '?')}</span>${st.dirty ? `<span class="badge tone-warn">${plural(st.dirty, 'uncommitted change')}</span>` : '<span class="badge tone-ok">clean</span>'}${st.sync ? `<span class="muted small">↑${st.sync.ahead} ↓${st.sync.behind} vs origin/${esc(x.baseBranch)}</span>` : ''}${st.last ? `<span class="muted small" title="${esc(st.last.subject)}">${esc(st.last.hash)} · ${esc(st.last.when)}</span>` : ''}`}</div>
        </div>
        <div class="field-row three">
          <label class="field"><span>Folder <span class="muted">(relative to the workspace, or an absolute path)</span></span><input class="input mono" data-input="repo-field" data-repo="${esc(x.name)}" data-field="path" data-key="rp-${esc(x.name)}" value="${esc(v.path)}"></label>
          <label class="field"><span>Base branch</span><input class="input mono" data-input="repo-field" data-repo="${esc(x.name)}" data-field="baseBranch" data-key="rb-${esc(x.name)}" value="${esc(v.baseBranch)}"></label>
          <label class="field"><span>Role <span class="muted">(helps the planner)</span></span><input class="input" data-input="repo-field" data-repo="${esc(x.name)}" data-field="role" data-key="rr-${esc(x.name)}" value="${esc(v.role || '')}" placeholder="e.g. Public REST API (NestJS)"></label>
        </div>
        <div class="gates">
          <div class="gates-head"><b>Checks</b><span class="muted small">run in order after each code or tests step · <i>only if changed</i> skips a check unless a changed file starts with that prefix</span></div>
          ${v.gates.length ? `<div class="gate-table"><div class="gt-row gt-head"><span>Name</span><span>Command</span><span>Only if changed</span><span>In folder</span><span></span></div>${v.gates
            .map(
              (g, i) => `<div class="gt-row">
              <input class="input sm" data-input="gate-field" data-repo="${esc(x.name)}" data-i="${i}" data-field="name" data-key="g-${esc(x.name)}-${i}-n" value="${esc(g.name)}" placeholder="lint">
              <input class="input sm mono" data-input="gate-field" data-repo="${esc(x.name)}" data-i="${i}" data-field="cmd" data-key="g-${esc(x.name)}-${i}-c" value="${esc(g.cmd)}" placeholder="npm run lint">
              <input class="input sm mono" data-input="gate-field" data-repo="${esc(x.name)}" data-i="${i}" data-field="when" data-key="g-${esc(x.name)}-${i}-w" value="${esc(g.when || '')}" placeholder="src/">
              <input class="input sm mono" data-input="gate-field" data-repo="${esc(x.name)}" data-i="${i}" data-field="dir" data-key="g-${esc(x.name)}-${i}-d" value="${esc(g.dir || '')}" placeholder=".">
              <button class="icon-btn" data-action="gate-remove" data-repo="${esc(x.name)}" data-i="${i}" title="Remove">${icon('x')}</button>
            </div>`
            )
            .join('')}</div>` : '<div class="muted small">No checks: agents get no automatic feedback in this repo.</div>'}
          <div class="row">
            <button class="btn ghost sm" data-action="gate-add" data-repo="${esc(x.name)}">${icon('plus')}Add check</button>
            ${suggested.map((g) => `<button class="gate-chip" data-action="gate-suggest" data-repo="${esc(x.name)}" data-name="${esc(g.name)}" data-cmd="${esc(g.cmd)}" title="Add: ${esc(g.cmd)}">${icon('plus')}${esc(g.name)}<code>${esc(g.cmd)}</code></button>`).join('')}
          </div>
        </div>
        ${x.services.length ? `<div class="gates svc-list">
          <div class="gates-head"><b>Services</b><span class="muted small">start outside the sandbox before the checks and stop after them · named in config.yaml (repos.${esc(x.name)}.services)</span></div>
          ${x.services.map((sv) => `<div class="svc-row"><code>${esc(sv.name)}</code><span class="mono small grow">${esc(sv.run)}</span><span class="chip small" title="${sv.from === 'user' ? 'Your own config: it runs as it is, unless the agents changed its files' : 'The project\'s config, which a commit can change: it runs once you let it'}">${sv.from === 'user' ? 'your config' : 'project config'}</span>${sv.state ? `<span class="badge tone-${sv.state === 'ready' ? 'ok' : sv.state === 'failed' ? 'error' : 'accent'}">${sv.state === 'ready' ? 'running' : sv.state}</span>` : ''}</div>`).join('')}
          ${x.servicesWaiting.length ? servicesWaitHtml(x.servicesWaiting, 'repo-approve-services', x.name) : ''}
        </div>` : ''}
        ${res ? gateResults(res) : ''}
        <div class="rc-actions">
          ${dirty ? `<button class="btn primary sm" data-action="repo-save" data-repo="${esc(x.name)}">${icon('check')}Save</button><button class="btn ghost sm" data-action="repo-cancel" data-repo="${esc(x.name)}">Cancel</button>` : `<button class="btn sm" data-action="repo-run" data-repo="${esc(x.name)}" ${x.gates.length ? '' : 'disabled'}>${icon('beaker')}Run checks now</button>`}
          <span class="grow"></span>
          <button class="btn ghost sm danger" data-action="repo-remove" data-repo="${esc(x.name)}">${icon('trash')}Remove</button>
        </div>
      </article>`;
    },
    actions: {
      'gate-add': (el) => {
        views.repos.draft(el.dataset.repo).gates.push({ name: '', cmd: '' });
        views.repos.render();
      },
      'gate-suggest': (el) => {
        views.repos.draft(el.dataset.repo).gates.push({ name: el.dataset.name, cmd: el.dataset.cmd });
        views.repos.render();
      },
      'gate-remove': (el) => {
        views.repos.draft(el.dataset.repo).gates.splice(+el.dataset.i, 1);
        views.repos.render();
      },
      'repo-cancel': (el) => {
        delete views.repos.drafts[el.dataset.repo];
        views.repos.render();
      },
      'repo-toggle': (el) => {
        const v = views.repos;
        const name = el.dataset.repo;
        // A form with unsaved changes stays open: Cancel or Save closes it.
        if (v.drafts[name]) return;
        v.open[name] = !v.open[name];
        v.render();
      },
      'repo-save': async (el) => {
        const v = views.repos;
        const d = v.drafts[el.dataset.repo];
        if (!d) return;
        if (await save({ method: 'saveRepo', params: { name: d.name, oldName: el.dataset.repo, layer: d } })) {
          delete v.drafts[el.dataset.repo];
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
        // Services that wait for your yes are read again with the repos, to show what they would run.
        if (r && r.results.some((g) => g.gate === '(services)')) await views.repos.load();
        else views.repos.render();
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
      ${p.repos.map((d, i) => `<label class="det-row"><input type="checkbox" class="pick-check" data-i="${i}" checked><b>${esc(d.name)}</b><span class="muted mono small" title="${esc(d.dir)}">${esc(d.outside ? d.dir.replace(/^\/Users\/[^/]+/, '~') : d.path)}</span>${d.outside ? '<span class="chip small" title="Saved with its absolute path">outside the workspace</span>' : ''}${d.stack.map((s) => `<span class="chip small">${esc(s)}</span>`).join('')}<span class="muted small">${d.gates.length ? `checks: ${d.gates.map((g) => esc(g.name)).join(', ')}` : 'no checks found'}</span>${d.baseBranch ? `<span class="muted small">${icon('branch')}${esc(d.baseBranch)}</span>` : ''}</label>`).join('')}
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

  /** The sections of Settings, in their order on the page: the list on its left jumps to them. */
  const SETTINGS_SECTIONS: readonly (readonly [string, string])[] = [
    ['general', 'How agents work'],
    ...(DESKTOP ? ([['workspace', 'Claudestrator directory'], ['workdirs', 'Work directories']] as const) : ([['workspace', 'Workspace']] as const)),
    ['safety', 'Safety'],
    ['claude', 'Claude Code'],
    ['skills', 'Skills'],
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

  // ---------- a plugin's page ----------

  /**
   * The tokens a plugin's page is told, so that it looks like the dashboard: sent as it loads and again when the
   * editor's theme changes, with the theme's kind.
   */
  const THEME_TOKENS = ['bg-app', 'bg-surface', 'bg-raised', 'bg-hover', 'bg-selected', 'code-bg', 'text-primary', 'text-secondary', 'text-link', 'text-on-accent', 'border-default', 'border-strong', 'border-focus', 'accent-default', 'accent-hover', 'button-secondary-bg', 'button-secondary-fg', 'button-secondary-hover', 'input-bg', 'input-fg', 'input-border', 'menu-bg', 'menu-fg', 'menu-selected-bg', 'menu-selected-fg', 'hue-run', 'hue-ok', 'hue-warn', 'hue-err', 'hue-blue', 'hue-green', 'hue-purple', 'hue-orange'];

  function pluginTheme(): { kind: 'dark' | 'light' | 'high-contrast'; tokens: Record<string, string> } {
    const css = getComputedStyle(document.body);
    const b = document.body.classList;
    const kind = b.contains('vscode-high-contrast') || b.contains('vscode-high-contrast-light') ? 'high-contrast' : b.contains('vscode-light') ? 'light' : 'dark';
    return { kind, tokens: Object.fromEntries(THEME_TOKENS.map((t) => [t, css.getPropertyValue(`--cs-${t}`).trim()])) };
  }

  /** What a plugin's page may ask of the dashboard, read from its message: open a link outside, or open a task. */
  function pluginAsk(data: unknown): { url: string } | { taskId: string } | null {
    if (data === null || typeof data !== 'object') return null;
    const { type, url, taskId } = data as { type?: unknown; url?: unknown; taskId?: unknown };
    if (type === 'claudestrator:open-url' && typeof url === 'string' && /^https?:\/\//i.test(url)) return { url };
    if (type === 'claudestrator:open-task' && typeof taskId === 'string' && /^[\w.-]{1,200}$/.test(taskId)) return { taskId };
    return null;
  }

  function approveHtml(a: { plugin: string; dir: string; script: string; args: string[] }, file: string): string {
    return `<div class="card plugin-approve">
      <h2>${icon('shield')}${esc(a.plugin)} needs to run its program</h2>
      <p>Its pages are served by a program of the plugin's own, run on this machine as you, with the editor's Node:</p>
      <pre class="mono small">${esc([a.script, ...a.args].join(' '))}</pre>
      <p class="muted small">from ${esc(a.dir)}</p>
      <p class="small">It can do what you can on this machine. Allow it only for a plugin you trust. You are asked again if the plugin changes what it runs.</p>
      <div class="row"><button class="btn primary" data-action="allow-plugin-backend" data-file="${esc(file)}">${icon('play')}Allow and open</button><button class="btn" data-action="nav" data-name="plugins">Back to Plugins</button></div>
    </div>`;
  }

  /** The frame, its origin, and what listens to it while the page is on screen. */
  let pluginFrame: { el: HTMLIFrameElement; origin: string; stop: () => void } | null = null;

  views['plugin-page'] = {
    async enter(route) {
      const file = route.plugin ?? '';
      const page = route.page ?? '';
      $('#view')!.innerHTML = `<div class="plugin-page" data-region="plugin-page"><div class="loading"><div class="spinner"></div></div></div>`;
      const r = await call('pluginPage', { file, page });
      // Left for another screen while its backend started.
      if (S.route !== route) return;
      if ('approve' in r) {
        patch('plugin-page', approveHtml(r.approve, file));
        return;
      }
      const menu = S.overview?.pluginMenus.find((m) => m.file === file);
      const link = menu && menu.pages.find((p) => p.page === page);
      const origin = new URL(r.url).origin;
      patch('plugin-page', `<iframe class="plugin-frame" src="${esc(r.url)}" title="${esc(menu && link ? `${link.title} · ${menu.plugin}` : 'Plugin page')}" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads"></iframe>`);
      const el = $<HTMLIFrameElement>('.plugin-frame');
      if (!el) return;
      const theme = () => el.contentWindow?.postMessage({ type: 'claudestrator:theme', ...pluginTheme() }, origin);
      // Only its own frame, from where it was opened, is heard.
      const onMessage = (e: MessageEvent) => {
        if (e.source !== el.contentWindow || e.origin !== origin) return;
        if (e.data && (e.data as { type?: unknown }).type === 'claudestrator:ready') return theme();
        const ask = pluginAsk(e.data);
        if (!ask) return;
        if ('url' in ask) void call('openExternal', { url: ask.url });
        else void go({ name: 'task', taskId: ask.taskId });
      };
      window.addEventListener('message', onMessage);
      el.addEventListener('load', theme);
      const watch = new MutationObserver(theme);
      watch.observe(document.body, { attributes: true, attributeFilter: ['class'] });
      pluginFrame = { el, origin, stop: () => (window.removeEventListener('message', onMessage), watch.disconnect()) };
    },
    leave() {
      pluginFrame?.stop();
      pluginFrame = null;
    },
    actions: {
      'allow-plugin-backend': async (el) => {
        await call('allowPluginBackend', { file: el.dataset.file ?? '' });
        await go(S.route);
      },
    },
  };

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
