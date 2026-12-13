// Plugins: the folders of agents and scenarios this project and you use, each to turn on or off, in two tabs (Tools,
// the plugins with a manifest; Scenarios, the libraries); a plugin's manifest (its settings, what starts it, the
// reviews it runs by itself on this machine, with their logs); and Browse, the catalog to install from, each plugin's
// popup with its README and pictures, a repository to name or a folder to pick. Registers `views.plugins` on
// window.CS (app.js).

/** A tab of the Plugins page. */
type PluginsTab = 'tools' | 'scenarios' | 'browse';

/** The popup of a plugin of the catalog: which, what was read of it (null while it is read), and its tab. */
interface PluginPopup {
  name: string;
  view: PluginDetailsView | null;
  tab: 'details' | 'setup';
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
  /** The tab shown; null until one is picked: Tools when there are tools, else Scenarios, else Browse. */
  tab: PluginsTab | null;
  /** The catalog as last read; null before. */
  catalog: PluginCatalogView | null;
  /** The address typed under Browse, to install from. */
  url: string;
  popup: PluginPopup | null;
  /** What is being installed (a catalog plugin's name, or `url`) or updated (a library file), its button busy. */
  busy: string | null;
  /** The libraries installed from git, with what is new upstream. */
  updates: PluginUpdates;
  load(): Promise<void>;
  loadUpdates(): Promise<void>;
  /** Reads the catalog (once a visit, again after an install). */
  loadCatalog(): Promise<void>;
  render(): void;
  /** The tab shown: as picked, or the first with something in it. */
  shownTab(): PluginsTab;
  openPopup(name: string): Promise<void>;
  renderPopup(): void;
  closePopup(): void;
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

  /** A plugin's picture as the catalog sent it (a data: URI only), or its initial on a tile of the accent's colour. */
  function pluginIcon(p: { name: string; icon: string | null }, size: 'md' | 'lg' = 'md'): string {
    return p.icon && /^data:image\//.test(p.icon) ? `<img class="plugin-icon ${size}" src="${p.icon}" alt="">` : `<span class="plugin-icon plugin-initial ${size}" aria-hidden="true">${esc(p.name.slice(0, 1).toUpperCase())}</span>`;
  }

  /** Install, Add (installed for another project, to list here) or a mark that this project has it. */
  function installButton(p: CatalogPluginView, size: 'sm' | 'lg' = 'sm'): string {
    const busy = views.plugins.busy === p.name;
    if (p.installed === 'listed') return `<span class="chip ${size === 'sm' ? 'small' : ''} tone-ok">${icon('check')}Installed</span>`;
    const title = p.installed ? 'Installed already, for another project: list it here' : p.setup.length ? `Clones it and runs: ${esc(p.setup.join('; '))}` : 'Clones it';
    return `<button class="btn ${size === 'sm' ? 'sm' : ''} ${p.installed ? '' : 'primary'}" data-action="plugin-install" data-name="${esc(p.name)}" ${views.plugins.busy ? 'disabled' : ''} title="${title}">${busy ? '<span class="spinner xs"></span>Installing…' : p.installed ? `${icon('plus')}Add` : `${icon('download')}Install`}</button>`;
  }

  /** A plugin of the catalog as a card: its picture, name, publisher and what it does; opens its popup. */
  function marketCard(p: CatalogPluginView): string {
    return `<li class="plugin-market-item">
      <button class="plugin-market-open" data-action="plugin-details" data-name="${esc(p.name)}" title="About ${esc(p.name)}">
        ${pluginIcon(p)}
        <span class="plugin-market-text">
          <span class="plugin-name">${esc(p.name)}</span>
          <span class="muted small">${p.publisher ? esc(p.publisher) : esc(p.repo)}</span>
          <span class="plugin-market-desc small">${esc(p.description)}</span>
        </span>
      </button>
      <div class="plugin-market-act">${installButton(p)}</div>
    </li>`;
  }

  /** Browse: the catalog's plugins, then a repository to install from and a folder to pick. */
  function browseTab(): string {
    const v = views.plugins;
    const cat = v.catalog;
    return `<div class="plugin-browse">
      <p class="muted small">${cat ? (cat.online ? 'Plugins of the Claudestrator catalog. Open one to read about it before you install it.' : 'Offline: the catalog this version carries.') : 'Reading the catalog…'}</p>
      ${cat ? `<ul class="plugin-market">${cat.plugins.map(marketCard).join('')}</ul>` : '<div class="loading"><div class="spinner"></div></div>'}
      <section class="card plugin-other">
        <h3>Other sources</h3>
        <div class="plugin-other-row">
          <label class="field grow"><span>From a git repository</span><input id="plugin-url" class="input mono" data-input="plugin-url" placeholder="https://github.com/owner/name.git" value="${esc(v.url)}" ${v.busy ? 'disabled' : ''}></label>
          <button class="btn" data-action="plugin-install-url" ${v.busy ? 'disabled' : ''}>${v.busy === 'url' ? '<span class="spinner xs"></span>Installing…' : `${icon('download')}Install`}</button>
          <button class="btn" data-action="lib-add" ${v.busy ? 'disabled' : ''}>${icon('folder')}A folder…</button>
        </div>
        <p class="muted small">From git, it is cloned into ~/.claudestrator/plugins and set up there once you allow what that runs. A folder of yours is listed where it is.</p>
      </section>
    </div>`;
  }

  const DATE = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'long', day: 'numeric' });

  /** The popup's body: its header (picture, name, publisher, Install), the facts, and Details (its README) or Setup. */
  function popupHtml(pop: PluginPopup): string {
    const card = views.plugins.catalog?.plugins.find((p) => p.name === pop.name) ?? null;
    const d = pop.view;
    const p: CatalogPluginView | null = d ?? card;
    if (!p) return '';
    const fact = (label: string, value: string) => `<div class="plugin-fact"><dt>${label}</dt><dd>${value}</dd></div>`;
    const date = d && d.updated && !Number.isNaN(Date.parse(d.updated)) ? DATE.format(new Date(d.updated)) : null;
    const facts = d
      ? `<dl class="plugin-facts">
          ${fact('Version', d.version ? esc(d.version) : '—')}
          ${fact('Last updated', date ?? '—')}
          ${fact('Publisher', d.publisher ? (d.web ? `<a data-href="${esc(`https://github.com/${d.publisher}`)}" tabindex="0" role="link">${esc(d.publisher)}${icon('ext')}</a>` : esc(d.publisher)) : '—')}
          ${fact('License', d.license ? esc(d.license) : '—')}
        </dl>`
      : '';
    const readme = d && d.readme ? `<div class="markdown plugin-readme">${window.CS.md(d.readme, d.images)}</div>` : `<p class="muted">${d ? 'Its repository has no README to show.' : ''}</p>`;
    const setup = `<div class="plugin-setup">
        <p>Install clones <code>${esc(p.repo)}</code> into <code>${esc(d ? d.dir : `~/.claudestrator/plugins/${p.name}`)}</code>${p.setup.length ? ', then runs there, as you, once you allow it:' : '. Nothing in it runs to install it.'}</p>
        ${p.setup.length ? `<pre class="code">${esc(p.setup.join('\n'))}</pre>` : ''}
        <p class="muted small">Update pulls its newest commits and runs the steps again, once you allow it. Remove takes it off the list, and can delete its folder.</p>
        <p class="muted small">A plugin's agents and its program run on your machine: install only one you trust.</p>
      </div>`;
    const tab = (id: PluginPopup['tab'], label: string) => `<button class="tab ${pop.tab === id ? 'active' : ''}" data-action="plugin-popup-tab" data-tab="${id}" role="tab" aria-selected="${pop.tab === id}">${label}</button>`;
    return `<div class="plugin-pop">
      <button class="btn ghost sm plugin-pop-x" data-action="plugin-popup-close" aria-label="Close">${icon('x')}</button>
      <header class="plugin-pop-head">
        ${pluginIcon(p, 'lg')}
        <div class="plugin-pop-title">
          <h2>${esc(p.name)}</h2>
          <p class="muted">${p.publisher ? `${esc(p.publisher)} · ` : ''}${d && d.web ? `<a data-href="${esc(d.web)}" tabindex="0" role="link" class="mono">${esc(d.web.replace(/^https:\/\//, ''))}${icon('ext')}</a>` : `<span class="mono">${esc(p.repo)}</span>`}</p>
          <p>${esc(p.description)}</p>
          ${d && d.stars ? `<p class="muted small">${icon('star')}${plural(d.stars, 'star')}</p>` : ''}
        </div>
        <div class="plugin-pop-act">${installButton(p, 'lg')}</div>
      </header>
      ${facts}
      <div class="tabs" role="tablist">${tab('details', 'Details')}${tab('setup', 'Setup')}</div>
      <div class="plugin-pop-body">${pop.tab === 'setup' ? setup : d ? readme : '<div class="loading"><div class="spinner"></div></div>'}</div>
    </div>`;
  }

  /** The popup's dialog, made once and kept outside the page's regions: drawing the page again leaves it open. */
  function popupDialog(): HTMLDialogElement {
    let dialog = document.querySelector<HTMLDialogElement>('dialog.plugin-dialog');
    if (dialog) return dialog;
    dialog = document.createElement('dialog');
    dialog.className = 'plugin-dialog';
    dialog.setAttribute('aria-label', 'Plugin');
    dialog.innerHTML = '<div data-region="plugin-popup"></div>';
    // A click on the backdrop (the dialog itself, outside its box) closes it; so do Esc and the close button.
    dialog.addEventListener('click', (e) => e.target === dialog && dialog.close());
    dialog.addEventListener('close', () => {
      views.plugins.popup = null;
    });
    document.body.appendChild(dialog);
    return dialog;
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
    tab: null,
    catalog: null,
    url: '',
    popup: null,
    busy: null,
    updates: {},
    async enter() {
      const entered = ++this.entered;
      $('#view')!.innerHTML = `<div class="page plugins-page" data-region="plugins"></div>`;
      this.runs = null;
      this.catalog = null;
      await this.load();
      if (entered === this.entered && window.CS.phoneMay('pluginCatalog')) void this.loadCatalog();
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
      this.closePopup();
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
    async loadCatalog() {
      const catalog = await call('pluginCatalog').catch(() => null);
      if (!catalog) return;
      this.catalog = catalog;
      this.render();
      this.renderPopup();
    },
    shownTab() {
      if (this.tab) return this.tab;
      const libs = this.c?.libraries ?? [];
      return libs.some((l) => l.plugin) ? 'tools' : libs.length ? 'scenarios' : 'browse';
    },
    async openPopup(name) {
      this.popup = { name, view: null, tab: 'details' };
      const dialog = popupDialog();
      this.renderPopup();
      if (!dialog.open && typeof dialog.showModal === 'function') dialog.showModal();
      const view = await attempt('pluginDetails', { name });
      if (!this.popup || this.popup.name !== name) return;
      if (!view) return this.closePopup();
      this.popup.view = view;
      this.renderPopup();
    },
    renderPopup() {
      if (this.popup) patch('plugin-popup', popupHtml(this.popup));
    },
    closePopup() {
      this.popup = null;
      const dialog = document.querySelector<HTMLDialogElement>('dialog.plugin-dialog');
      if (dialog && dialog.open) dialog.close();
    },
    async install(from, value) {
      this.busy = from === 'url' ? 'url' : value;
      this.render();
      this.renderPopup();
      const r = await attempt('installPlugin', { from, value });
      this.busy = null;
      if (r && r.added) {
        toast(`Plugin ${r.added} added`, 'ok');
        if (from === 'url') this.url = '';
        await loadOverview();
        await this.load();
        await this.loadCatalog();
        if (this.popup && this.popup.name === value) {
          const view = await call('pluginDetails', { name: value }).catch(() => null);
          if (view && this.popup && this.popup.name === value) this.popup.view = view;
        }
      }
      this.render();
      this.renderPopup();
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
      const tools = libs.filter((l) => l.plugin);
      const scenarios = libs.filter((l) => !l.plugin);
      // The phone installs nothing: no Browse there.
      const browse = window.CS.phoneMay('pluginCatalog');
      const picked = this.shownTab();
      const tab = picked === 'browse' && !browse ? (tools.length ? 'tools' : 'scenarios') : picked;
      const tabButton = (id: PluginsTab, label: string, count: number | null, ic: string) => `<button class="tab ${tab === id ? 'active' : ''}" data-action="plugins-tab" data-tab="${id}" role="tab" aria-selected="${tab === id}">${icon(ic)}${label}${count === null ? '' : `<span class="count">${count}</span>`}</button>`;
      const empty = (what: string, hint: string) => `<div class="empty-state">${icon('puzzle', 'big')}<h2>No ${what} yet</h2><p class="muted">${hint}</p>${browse ? `<button class="btn primary" data-action="plugins-tab" data-tab="browse">${icon('plus')}Browse plugins</button>` : ''}</div>`;
      const body =
        tab === 'browse' ? browseTab()
        : tab === 'tools' ? (tools.length ? `<p class="muted small plugin-tab-hint">Plugins with a manifest: settings, what starts them, and the reviews they run by themselves on this machine.</p><ul class="plugin-tiles">${tools.map((l) => pluginCard(l, c)).join('')}</ul><div data-region="plugin-runs"></div>` : empty('tools', 'Tools are plugins with a manifest, such as githor or prowl: install one from the catalog.'))
        : scenarios.length ? `<p class="muted small plugin-tab-hint">Agents and scenarios you start as tasks. Agents and scenarios of this project move into one from the Agents and Scenarios pages.</p><ul class="plugin-tiles">${scenarios.map((l) => pluginCard(l, c)).join('')}</ul>` : empty('scenario libraries', 'Add a folder with a <code>library.yaml</code>, or an empty folder to start one.');
      patch(
        'plugins',
        `<div class="page-head">
          <div><h1>${icon('puzzle')}Plugins</h1>
          <p class="lead">Agents and scenarios kept in a folder of their own (<code>library.yaml</code>), for all your projects or for this one. They load before your config, so this project can change their agents without touching the plugin. Turn one off to keep it listed without loading it.</p></div>
          ${browse ? `<div class="row"><button class="btn primary" data-action="plugins-tab" data-tab="browse">${icon('plus')}Add plugin…</button></div>` : ''}
        </div>
        ${c.ok ? '' : errorsHtml(c.errors)}
        <div class="tabs plugin-tabs" role="tablist">${tabButton('tools', 'Tools', tools.length, 'zap')}${tabButton('scenarios', 'Scenarios', scenarios.length, 'wand')}${browse ? tabButton('browse', 'Browse', null, 'search') : ''}</div>
        <div class="plugin-tab-body">${body}</div>`
      );
      if (tab === 'tools') this.renderRuns();
    },
    actions: {
      'plugins-tab': async (el) => {
        const v = views.plugins;
        const tab = el.dataset.tab;
        v.tab = tab === 'tools' || tab === 'scenarios' || tab === 'browse' ? tab : null;
        v.render();
        if (v.tab === 'browse' && !v.catalog) await v.loadCatalog();
      },
      'plugin-details': (el) => views.plugins.openPopup(el.dataset.name ?? ''),
      'plugin-popup-close': () => views.plugins.closePopup(),
      'plugin-popup-tab': (el) => {
        const pop = views.plugins.popup;
        if (!pop) return;
        pop.tab = el.dataset.tab === 'setup' ? 'setup' : 'details';
        views.plugins.renderPopup();
      },
      'plugin-install': (el) => views.plugins.install('catalog', el.dataset.name ?? ''),
      'plugin-install-url': async () => {
        const url = (views.plugins.url || $<HTMLInputElement>('#plugin-url')?.value || '').trim();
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
      'plugin-url': (el) => {
        views.plugins.url = el.value;
      },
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
