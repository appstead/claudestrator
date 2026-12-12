// Plugins: the folders of agents and scenarios this project and you use, each to turn on or off; a plugin's manifest
// (its settings, what starts it, the reviews it runs by itself on this machine, with their logs). Registers
// `views.plugins` on window.CS (app.js).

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
  /** Add plugin is open: the catalog, a repository to name, a folder to pick. */
  adding: boolean;
  /** The catalog as last read; null before. */
  catalog: PluginCatalogView | null;
  /** What is being installed (a catalog plugin's name, or `url`) or updated (a library file), its button busy. */
  busy: string | null;
  /** The libraries installed from git, with what is new upstream. */
  updates: PluginUpdates;
  load(): Promise<void>;
  loadUpdates(): Promise<void>;
  render(): void;
  renderAdd(): void;
  /** Installs from the catalog or a repository, then shows what was added. */
  install(from: 'catalog' | 'url', value: string): Promise<void>;
  /** Reads the runs, and the log watched, after any read under way. */
  loadRuns(): Promise<void>;
  readRuns(): Promise<void>;
  renderRuns(): void;
}

// Merges into `Views` of globals.d.ts, which is where the shell reads these screens.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
interface Views {
  plugins: PluginsView;
}

(function () {
  const { call, attempt, save, errorsHtml, toast, icon, esc, $, plural, ago, views, patch, S, persist, loadOverview, OUTPUT_INFO, EFFORT_LABEL, EFFORT_HINT, ALL_EFFORTS, modelChoices } = window.CS;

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
      <div class="plugin-meta">${holds ? `<span class="muted small">${holds}</span>` : ''}${problem ? `<span class="chip small warn">${icon('alert')}${problem}</span>` : ''}${l.enabled ? '' : '<span class="chip small">off</span>'}${fromGit(l.file)}<span class="grow"></span><span class="chip small" title="${l.scope === 'user' ? 'Listed in ~/.claudestrator/config.yaml' : "Listed in this project's .claudestrator/config.yaml: teammates get it too"}">${l.scope === 'user' ? 'all my projects' : 'this project'}</span></div>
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

  /** A plugin installed from git: says so, and what is new upstream, with Update. */
  function fromGit(file: string): string {
    const u = views.plugins.updates[file];
    if (!u) return '';
    const busy = views.plugins.busy === file;
    const newer = u.behind ? `<span class="chip small tone-info" title="Its repository has commits this copy has not">${plural(u.behind, 'new commit')}</span><button class="btn sm" data-action="plugin-update" data-file="${esc(file)}" ${busy ? 'disabled' : ''}>${busy ? '<span class="spinner xs"></span>Updating…' : `${icon('download')}Update`}</button>` : '';
    return `<span class="chip small" title="Installed from git, in ~/.claudestrator/plugins">from git</span>${newer}`;
  }

  /** A plugin of the catalog: what it is, where from, and Install, Add (cloned for another project) or that it is here. */
  function catalogRow(p: CatalogPluginView): string {
    const busy = views.plugins.busy === p.name;
    const button = p.installed === 'listed'
      ? `<span class="chip small tone-ok">${icon('check')}added</span>`
      : `<button class="btn sm ${p.installed ? '' : 'primary'}" data-action="plugin-install" data-name="${esc(p.name)}" ${views.plugins.busy ? 'disabled' : ''} title="${p.installed ? 'Installed already, for another project: list it here' : p.setup.length ? `Clones it and runs: ${esc(p.setup.join('; '))}` : 'Clones it'}">${busy ? '<span class="spinner xs"></span>Installing…' : p.installed ? `${icon('plus')}Add` : `${icon('download')}Install`}</button>`;
    return `<li class="plugin-catalog-item">
      <div class="grow"><span class="plugin-name">${esc(p.name)}</span><p class="muted small">${esc(p.description)}</p><p class="muted small mono">${esc(p.repo)}</p></div>
      ${button}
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
    adding: false,
    catalog: null,
    busy: null,
    updates: {},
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
      if (window.CS.phoneMay('pluginUpdates')) void this.loadUpdates();
    },
    async loadUpdates() {
      const updates = await call('pluginUpdates').catch(() => null);
      if (!updates) return;
      this.updates = updates;
      this.render();
    },
    renderAdd() {
      const cat = this.catalog;
      if (!this.adding) return void patch('plugins-add', '');
      patch('plugins-add', `<section class="card plugin-add">
        <div class="plugin-group-head"><h2>Add a plugin</h2><span class="muted small">${cat ? (cat.online ? 'From the Claudestrator catalog, or any git repository, or a folder of yours.' : 'Offline: the catalog this version carries.') : 'Reading the catalog…'}</span><span class="grow"></span><button class="btn ghost sm" data-action="plugins-add" aria-label="Close">${icon('x')}</button></div>
        ${cat ? `<ul class="plugin-catalog">${cat.plugins.map(catalogRow).join('')}</ul>` : '<div class="loading"><div class="spinner"></div></div>'}
        <div class="plugin-add-other">
          <label class="field grow"><span>From a git repository</span><input id="plugin-url" class="input mono" placeholder="https://github.com/owner/name.git" ${this.busy ? 'disabled' : ''}></label>
          <button class="btn" data-action="plugin-install-url" ${this.busy ? 'disabled' : ''}>${this.busy === 'url' ? '<span class="spinner xs"></span>Installing…' : `${icon('download')}Install`}</button>
          <button class="btn" data-action="lib-add" ${this.busy ? 'disabled' : ''}>${icon('folder')}A folder…</button>
        </div>
        <p class="muted small">From git, it is cloned into ~/.claudestrator/plugins and set up there once you allow what that runs. A folder of yours is listed where it is.</p>
      </section>`);
    },
    async install(from, value) {
      this.busy = from === 'url' ? 'url' : value;
      this.renderAdd();
      const r = await attempt('installPlugin', { from, value });
      this.busy = null;
      if (r && r.added) {
        toast(`Plugin ${r.added} added`, 'ok');
        this.adding = false;
        this.catalog = null;
        await loadOverview();
        await this.load();
      }
      this.renderAdd();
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
          <div class="row"><button class="btn primary" data-action="plugins-add" aria-expanded="${this.adding}">${icon('plus')}Add plugin…</button></div>
        </div>
        <div data-region="plugins-add"></div>
        ${c.ok ? '' : errorsHtml(c.errors)}
        ${libs.length
          ? `${pluginGroup({ title: 'Scenarios', hint: 'Agents and scenarios you start as tasks.', libs: libs.filter((l) => !l.plugin), c })}${pluginGroup({ title: 'Tools', hint: 'Plugins with a manifest: settings, what starts them, and the reviews they run by themselves on this machine.', libs: libs.filter((l) => l.plugin), c })}`
          : `<div class="empty-state">${icon('puzzle', 'big')}<h2>No plugins yet</h2><p class="muted">Add a folder with a <code>library.yaml</code>, or an empty folder to start one. Agents and scenarios of this project move into a plugin from the Agents and Scenarios pages.</p></div>`}
        <div data-region="plugin-runs"></div>`
      );
      this.renderAdd();
      this.renderRuns();
    },
    actions: {
      'plugins-add': async () => {
        const v = views.plugins;
        v.adding = !v.adding;
        v.render();
        if (!v.adding || v.catalog) return;
        v.catalog = (await attempt('pluginCatalog')) ?? null;
        v.renderAdd();
      },
      'plugin-install': (el) => views.plugins.install('catalog', el.dataset.name ?? ''),
      'plugin-install-url': async () => {
        const url = ($<HTMLInputElement>('#plugin-url')?.value ?? '').trim();
        if (!url) return void toast('Paste the address of a git repository first', 'warn');
        await views.plugins.install('url', url);
      },
      'plugin-update': async (el) => {
        const v = views.plugins;
        const file = el.dataset.file ?? '';
        v.busy = file;
        v.render();
        const r = await attempt('updatePlugin', { file });
        v.busy = null;
        if (r && r.updated) {
          toast('Plugin updated', 'ok');
          await loadOverview();
          await v.load();
        } else v.render();
      },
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
})();
